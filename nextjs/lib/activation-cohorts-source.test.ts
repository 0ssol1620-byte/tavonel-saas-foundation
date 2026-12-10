import { describe, expect, it } from "vitest";
import {
  activationRecordsFromRows,
  processingCostByWorkspace,
  SAMPLE_VIEW_TO_COMPILE,
  UNRECORDED_PROCESSING_COST,
  type CompileJobRow,
} from "./activation-cohorts-source";

/*
  Masterplan §0-2 #4: the wiring from the rows the product keeps to §15.3's cohorts.

  Three things are worth holding here, and each is a way the number could be wrong:

    - a row that is not evidence does not become a record (a draft job, an unused query window, an
      MCP call that failed);
    - a workspace-only row is attributed to a person only when the caller says on what basis, and
      otherwise is counted as unattributed rather than keyed to a guess;
    - a corpus is the thing R1 compares, so a second version of the same collection is a revision
      and a collection that was promoted once is not.
*/

const owner = { basis: "workspace_owner" as const, resolve: (workspaceKey: string) => (workspaceKey === "pilot-1" ? "user-1" : null) };

const job = (overrides: Partial<CompileJobRow> = {}): CompileJobRow => ({
  job_id: "cjob-1",
  workspace_key: "pilot-1",
  created_by_user_id: "user-1",
  collection_id: null,
  state: "ready",
  created_at: "2026-11-20T09:00:00.000Z",
  ...overrides,
});

describe("A1 and R1 come from rows that name the person", () => {
  it("counts a candidate only where one exists", () => {
    const { records, rowsRead } = activationRecordsFromRows({
      compileJobs: [job(), job({ job_id: "cjob-2", state: "uploading" })],
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ workspaceKey: "pilot-1", userId: "user-1", step: "candidate_created" });
    // The corpus key is the collection, so two candidates over one collection are one corpus.
    expect(records[0].corpusKey).toBe("job:cjob-1");
    expect(rowsRead.candidate_created).toBe(1);
  });

  it("keeps the collection as the corpus when the job has one", () => {
    const { records } = activationRecordsFromRows({ compileJobs: [job({ collection_id: "collection-0123456789abcdef0123456789abcdef" })] });
    expect(records[0].corpusKey).toBe("collection-0123456789abcdef0123456789abcdef");
  });

  it("reads a second promoted version of one collection as a revision, and a first version as nothing", () => {
    const version = (manifest: string, at: string) => ({
      workspace_key: "pilot-1",
      collection_id: "collection-0123456789abcdef0123456789abcdef",
      manifest_digest: manifest,
      created_by: "user-1",
      created_at: at,
      first_promoted_at: at,
    });
    const { records } = activationRecordsFromRows({
      worldVersions: [
        version("sha256:first", "2026-11-01T00:00:00.000Z"),
        version("sha256:second", "2026-11-05T00:00:00.000Z"),
        { ...version("sha256:other", "2026-11-06T00:00:00.000Z"), collection_id: "collection-fedcba9876543210fedcba9876543210" },
      ],
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ step: "source_revision", at: "2026-11-05T00:00:00.000Z" });
  });

  it("carries the workspace's access tier when the caller has one", () => {
    const { records } = activationRecordsFromRows({
      compileJobs: [job()],
      access: new Map([["pilot-1", "trial" as const]]),
    });
    expect(records[0].accessSource).toBe("trial");
  });
});

describe("A2 and A3 come from rows that name only a workspace", () => {
  it("skips a month with no answers and reads one that had them", () => {
    const { records, rowsRead, unattributed } = activationRecordsFromRows({
      queryWindows: [
        { workspace_key: "pilot-1", window_started_at: "2026-11-01T00:00:00.000Z", used_units: 0 },
        { workspace_key: "pilot-1", window_started_at: "2026-12-01T00:00:00.000Z", used_units: 3 },
      ],
      attribution: owner,
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ step: "grounded_answer", userId: "user-1", at: "2026-12-01T00:00:00.000Z" });
    expect(rowsRead.grounded_answer).toBe(1);
    expect(unattributed.grounded_answer).toBeUndefined();
  });

  it("drops a workspace with no resolvable owner and counts it, rather than inventing an actor", () => {
    const { records, unattributed } = activationRecordsFromRows({
      queryWindows: [{ workspace_key: "pilot-9", window_started_at: "2026-12-01T00:00:00.000Z", used_units: 3 }],
      attribution: owner,
    });
    expect(records).toHaveLength(0);
    expect(unattributed.grounded_answer).toBe(1);
  });

  it("counts no record at all when the caller offers no attribution basis", () => {
    const { records, unattributed } = activationRecordsFromRows({
      queryWindows: [{ workspace_key: "pilot-1", window_started_at: "2026-12-01T00:00:00.000Z", used_units: 1 }],
    });
    expect(records).toHaveLength(0);
    expect(unattributed.grounded_answer).toBe(1);
  });

  it("reads only MCP calls that succeeded", () => {
    const { records, rowsRead } = activationRecordsFromRows({
      mcpToolCalls: [
        { workspace_key: "pilot-1", created_at: "2026-12-02T00:00:00.000Z", tool: "search", outcome: "ok" },
        { workspace_key: "pilot-1", created_at: "2026-12-02T00:00:01.000Z", tool: "fetch", outcome: "tool_error" },
        { workspace_key: "pilot-1", created_at: "2026-12-02T00:00:02.000Z", tool: "search", outcome: "forbidden_scope" },
      ],
      attribution: owner,
    });
    expect(records).toHaveLength(1);
    expect(records[0].step).toBe("external_consumption");
    expect(rowsRead.external_consumption).toBe(1);
  });
});

describe("per-workspace processing cost", () => {
  const settle = (tenant: string, microusd: number) => ({
    tenant_id: tenant, entry_kind: "settle", spent_delta_microusd: microusd, created_at: "2026-12-01T00:00:00.000Z",
  });

  it("adds settled spend and nothing a reservation has not spent", () => {
    const costs = processingCostByWorkspace([
      settle("pilot-1", 3_000),
      settle("pilot-1", 2_000),
      { tenant_id: "pilot-1", entry_kind: "reserve", spent_delta_microusd: 0, created_at: "2026-12-01T00:00:00.000Z" },
      { tenant_id: "pilot-2", entry_kind: "release", spent_delta_microusd: 0, created_at: "2026-12-01T00:00:00.000Z" },
    ]);
    expect(costs.get("pilot-1")).toEqual({ spentMicrousd: 5_000, settlements: 2 });
    expect(costs.has("pilot-2")).toBe(false);
  });

  it("names the costs it does not hold, so no total reads as a margin", () => {
    expect(UNRECORDED_PROCESSING_COST.join(" ")).toContain("OCR pages");
    expect(UNRECORDED_PROCESSING_COST.join(" ")).toContain("support time");
  });
});

describe("the sample-to-compile join", () => {
  it("is recorded as a refusal with the missing identifier, not as a rate", () => {
    expect(SAMPLE_VIEW_TO_COMPILE.id).toBe("sample_view_to_compile");
    expect(SAMPLE_VIEW_TO_COMPILE.refusal).toContain("no identifier");
  });
});
