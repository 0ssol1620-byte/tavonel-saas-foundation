import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadStructureCandidates } from "./retrieval-store";

/*
  loadStructureCandidates takes at most 2,000 units of a run. With no `order` PostgREST returns an
  arbitrary 2,000, so a large World gave the structure channel a subset that could change between two
  identical questions (ADR-incremental-multi-doc-world-compile §1.5; ViDoRe V3 finance_en pilot, 9 of 31
  repeated queries changed their top 10). `order=unit_id.asc` is a total order within a workspace, so the
  subset is repeatable -- repeatable, not relevant: units past the 2,000th are still never candidates.
*/

const RUN = `retrieval-run-${"a".repeat(32)}`;
let urls: URL[];

beforeEach(() => {
  urls = [];
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubGlobal("fetch", async (url: string | URL) => {
    urls.push(new URL(String(url)));
    return { ok: true, status: 200, json: async () => [] } as unknown as Response;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function unitsQuery(flag: string | undefined) {
  vi.stubEnv("TAVONEL_LARGE_WORLD_COMPILE", flag);
  urls = [];
  expect((await loadStructureCandidates("pilot-acme01", RUN, 2000)).ok).toBe(true);
  return urls.find((url) => url.pathname.endsWith("/foundation_retrieval_units"))!.searchParams;
}

describe("structure candidate order", () => {
  it("asks for unit_id order whatever the large-World flag says", async () => {
    for (const flag of [undefined, "false", "true"]) expect((await unitsQuery(flag)).get("order")).toBe("unit_id.asc");
  });

  it("keeps the rest of the query as it was", async () => {
    const query = await unitsQuery(undefined);
    expect([...query.keys()]).toEqual(["select", "workspace_key", "compile_run_id", "order", "limit"]);
    expect(query.get("limit")).toBe("2000");
  });
});
