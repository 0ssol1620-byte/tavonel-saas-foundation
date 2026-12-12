import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { adminConfig, adminRequest } = vi.hoisted(() => ({
  adminConfig: vi.fn(),
  adminRequest: vi.fn(),
}));
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: adminConfig,
  supabaseAdminRequest: adminRequest,
}));

import {
  clearRetrievalUnitQuarantine,
  loadQuarantinedUnitIds,
  loadStructureCandidates,
  loadUnitDocumentIds,
  loadUnitsByIds,
  quarantineRetrievalUnit,
} from "./retrieval-store";

const migration = readFileSync(
  resolve(
    import.meta.dirname,
    "../../supabase/migrations/20261212140000_retrieval_unit_quarantine.sql",
  ),
  "utf8",
);

const workspaceKey = "pilot-test1";
const compileRunId = `retrieval-run-${"a".repeat(32)}`;
const quarantinedUnitId = `retrieval-unit-${"b".repeat(32)}`;
const cleanUnitId = `retrieval-unit-${"c".repeat(32)}`;

function jsonResponse(rows: unknown, ok = true): Response {
  return { ok, json: async () => rows } as Response;
}

describe("retrieval unit quarantine migration", () => {
  it("keeps the registry separate from derived unit rows so recompilation cannot clear it", () => {
    expect(migration).toContain(
      "create table public.foundation_retrieval_unit_quarantines",
    );
    expect(migration).toContain(
      "create table public.foundation_retrieval_unit_quarantine_events",
    );
    // No foreign key into the derived units table: deleting/recompiling units must not
    // delete or block the quarantine, and the deterministic unit_id reapplies it.
    expect(migration).not.toMatch(
      /references public\.foundation_retrieval_units/,
    );
    expect(migration).toContain("where cleared_at is null");
  });

  it("excludes actively quarantined units from lexical and dense candidate generation", () => {
    // One NOT EXISTS per candidate path: lexical once, dense once per metric branch.
    expect(
      migration.match(/foundation_retrieval_unit_quarantines q/g)?.length,
    ).toBeGreaterThanOrEqual(4);
    expect(migration).toContain("and q.cleared_at is null");
    expect(migration).toContain(
      "create or replace function public.search_foundation_retrieval_units_lexical",
    );
    expect(migration).toContain(
      "create or replace function public.search_foundation_retrieval_units_dense",
    );
    // The 0052 operator qualification must survive the dense rewrite.
    expect(migration).toContain("operator(public.<=>)");
    expect(migration).toContain("operator(public.<->)");
    expect(migration).toContain("operator(public.<#>)");
  });

  it("writes the audit event in the same RPC as the state change, idempotently", () => {
    expect(migration).toContain(
      "create or replace function public.quarantine_foundation_retrieval_unit",
    );
    expect(migration).toContain(
      "create or replace function public.clear_foundation_retrieval_unit_quarantine",
    );
    expect(migration.match(/'quarantined', p_actor, p_reason/g)?.length).toBe(1);
    expect(migration.match(/'cleared', p_actor, p_reason/g)?.length).toBe(1);
    expect(migration).toContain("already_active");
    expect(migration).toContain("already_cleared");
    // Clearing fills in cleared_* on the kept row; nothing is ever deleted.
    expect(migration).not.toMatch(/delete from public\.foundation_retrieval_unit_quarantine/);
  });

  it("grants nothing to customer roles and read-only table access to service_role", () => {
    expect(migration).toContain(
      "grant select on public.foundation_retrieval_unit_quarantines to service_role;",
    );
    expect(migration).toContain(
      "grant select on public.foundation_retrieval_unit_quarantine_events to service_role;",
    );
    expect(migration).not.toMatch(
      /grant (insert|update|delete|all)[^;]*foundation_retrieval_unit_quarantine/,
    );
    expect(migration.match(/^security definer$/gm)?.length).toBe(4);
    expect(migration.match(/^set search_path = ''$/gm)?.length).toBe(4);
    expect(migration).not.toMatch(/grant execute .* to (authenticated|anon|public);/);
  });
});

describe("retrieval unit quarantine store", () => {
  beforeEach(() => {
    adminConfig.mockReset();
    adminRequest.mockReset();
    adminConfig.mockReturnValue({ url: "https://example.supabase.co", key: "service" });
  });

  function routeQuarantineRead(rows: unknown, ok = true) {
    adminRequest.mockImplementation(async (_config: unknown, rawPath: string) => {
      const path = decodeURIComponent(rawPath);
      if (path.includes("foundation_retrieval_unit_quarantines")) {
        return jsonResponse(rows, ok);
      }
      throw new Error(`unexpected path ${path}`);
    });
  }

  it("loads only active quarantined unit ids, ignoring malformed rows", async () => {
    routeQuarantineRead([{ unit_id: quarantinedUnitId }, { unit_id: "" }, { unit_id: 7 }]);
    const result = await loadQuarantinedUnitIds(workspaceKey);
    expect(result).toEqual({ ok: true, value: new Set([quarantinedUnitId]) });
    const path = adminRequest.mock.calls[0]?.[1] as string;
    expect(path).toContain("cleared_at=is.null");
    expect(path).toContain(`workspace_key=eq.${workspaceKey}`);
  });

  it("fails closed when the registry cannot be read", async () => {
    routeQuarantineRead([], false);
    await expect(loadQuarantinedUnitIds(workspaceKey)).resolves.toEqual({
      ok: false,
      code: "RETRIEVAL_STORE_READ_FAILED",
    });
    await expect(
      loadUnitsByIds(workspaceKey, compileRunId, [cleanUnitId]),
    ).resolves.toEqual({ ok: false, code: "RETRIEVAL_STORE_READ_FAILED" });
  });

  it("never hydrates a quarantined unit, even if ranking selected it", async () => {
    adminRequest.mockImplementation(async (_config: unknown, rawPath: string) => {
      const path = decodeURIComponent(rawPath);
      if (path.includes("foundation_retrieval_unit_quarantines")) {
        return jsonResponse([{ unit_id: quarantinedUnitId }]);
      }
      if (path.includes("foundation_retrieval_units")) {
        // The hydration query must not even ask for the quarantined id.
        expect(path).not.toContain(quarantinedUnitId);
        expect(path).toContain(cleanUnitId);
        return jsonResponse([
          {
            unit_id: cleanUnitId,
            unit_type: "section",
            document_id: "doc-1",
            document_version_key: "d".repeat(64),
            text: "clean text",
            page_number1: 1,
            bbox1000: [0, 0, 10, 10],
            claim_ids: [],
            entity_ids: [],
            evidence_ids: [],
            authority: null,
          },
        ]);
      }
      throw new Error(`unexpected path ${path}`);
    });
    const result = await loadUnitsByIds(workspaceKey, compileRunId, [
      quarantinedUnitId,
      cleanUnitId,
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.map((unit) => unit.unitId)).toEqual([cleanUnitId]);
  });

  it("treats a quarantined unit as not admitted and keeps it out of structure seeds", async () => {
    adminRequest.mockImplementation(async (_config: unknown, rawPath: string) => {
      const path = decodeURIComponent(rawPath);
      if (path.includes("foundation_retrieval_unit_quarantines")) {
        return jsonResponse([{ unit_id: quarantinedUnitId }]);
      }
      if (path.includes("select=unit_id,document_id")) {
        expect(path).not.toContain(quarantinedUnitId);
        return jsonResponse([{ unit_id: cleanUnitId, document_id: "doc-1" }]);
      }
      if (path.includes("select=unit_id,claim_ids,entity_ids")) {
        return jsonResponse([
          { unit_id: quarantinedUnitId, claim_ids: ["claim-x"], entity_ids: [] },
          { unit_id: cleanUnitId, claim_ids: [], entity_ids: ["entity-y"] },
        ]);
      }
      throw new Error(`unexpected path ${path}`);
    });
    const documents = await loadUnitDocumentIds(workspaceKey, compileRunId, [
      quarantinedUnitId,
      cleanUnitId,
    ]);
    expect(documents.ok).toBe(true);
    if (documents.ok) {
      expect(documents.value.has(quarantinedUnitId)).toBe(false);
      expect(documents.value.get(cleanUnitId)).toBe("doc-1");
    }
    const seeds = await loadStructureCandidates(workspaceKey, compileRunId, 100);
    expect(seeds.ok).toBe(true);
    if (seeds.ok) expect(seeds.value.map((seed) => seed.unitId)).toEqual([cleanUnitId]);
  });

  it("validates operator input before any RPC and maps idempotent results", async () => {
    await expect(
      quarantineRetrievalUnit({
        workspaceKey,
        unitId: "not-a-unit",
        reason: "contaminated",
        actor: "operator:test",
      }),
    ).resolves.toEqual({ ok: false, code: "RETRIEVAL_SCOPE_INVALID" });
    expect(adminRequest).not.toHaveBeenCalled();

    adminRequest.mockImplementation(async (_config: unknown, rawPath: string) => {
      const path = decodeURIComponent(rawPath);
      if (path.includes("rpc/quarantine_foundation_retrieval_unit")) {
        return jsonResponse([{ quarantine_id: "q-1", already_active: true }]);
      }
      if (path.includes("rpc/clear_foundation_retrieval_unit_quarantine")) {
        return jsonResponse([{ quarantine_id: null, already_cleared: true }]);
      }
      throw new Error(`unexpected path ${path}`);
    });
    await expect(
      quarantineRetrievalUnit({
        workspaceKey,
        unitId: quarantinedUnitId,
        reason: "instruction-like contamination",
        actor: "operator:test",
      }),
    ).resolves.toEqual({
      ok: true,
      value: { quarantineId: "q-1", alreadyActive: true },
    });
    await expect(
      clearRetrievalUnitQuarantine({
        workspaceKey,
        unitId: quarantinedUnitId,
        reason: "verified clean",
        actor: "operator:test",
      }),
    ).resolves.toEqual({
      ok: true,
      value: { quarantineId: null, alreadyCleared: true },
    });
  });
});
