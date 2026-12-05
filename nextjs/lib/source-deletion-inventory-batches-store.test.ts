import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { request, config } = vi.hoisted(() => ({ request: vi.fn(), config: vi.fn() }));
vi.mock("./supabase-admin", () => ({ supabaseAdminRequest: request, readSupabaseAdminConfig: config }));
import {
  finalizeSourceDeletionInventoryBatches,
  readSourceDeletionInventoryProgress,
  restartSourceDeletionInventory,
  recordSourceDeletionInventoryBatch,
  type SourceDeletionInventoryBatch,
} from "./source-deletion-inventory-store";

const sha = (character: string) => `sha256:${character.repeat(64)}`;
const batch: SourceDeletionInventoryBatch = {
  deletionId: sha("a"), generation: 0, batchIndex: 0,
  objects: [{ key: "quarantine/pilot-acme01/doc/source", sizeBytes: 5, sha256: sha("c") }],
  listingSha256: sha("d"), prevChainSha256: null, chainSha256: sha("e"),
  nextCursor: { scan: 0, after: "quarantine/pilot-acme01/doc/source" },
};

beforeEach(() => {
  vi.resetAllMocks();
  config.mockReturnValue({});
});

describe("batched inventory store (WO-LI-3)", () => {
  it("reads progress and refuses a shape that would let a worker resume from nowhere", async () => {
    request.mockResolvedValueOnce(Response.json({
      generation: 0, notBefore: null, exhausted: false,
      batchCount: 0, objectCount: 0, totalBytes: 0, chainSha256: null, nextCursor: null, attested: false }));
    await expect(readSourceDeletionInventoryProgress(sha("a"))).resolves.toEqual({
      ok: true, progress: { generation: 0, notBefore: null, exhausted: false, batchCount: 0, objectCount: 0, totalBytes: 0, chainSha256: null, nextCursor: null, attested: false } });

    request.mockResolvedValueOnce(Response.json({
      generation: 1, notBefore: "2026-11-30T12:10:00Z", exhausted: false,
      batchCount: 2, objectCount: 40, totalBytes: 100, chainSha256: sha("e"), nextCursor: { scan: 1, after: "k" }, attested: false }));
    await expect(readSourceDeletionInventoryProgress(sha("a"))).resolves.toMatchObject({
      ok: true, progress: { batchCount: 2, nextCursor: { scan: 1, after: "k" } } });

    // Batches recorded but no cursor, or a cursor with no batches: unreadable, never guessed.
    request.mockResolvedValueOnce(Response.json({
      generation: 0, notBefore: null, exhausted: false,
      batchCount: 2, objectCount: 40, totalBytes: 100, chainSha256: sha("e"), nextCursor: null, attested: false }));
    await expect(readSourceDeletionInventoryProgress(sha("a")))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_PROGRESS_INVALID" });
    request.mockResolvedValueOnce(Response.json({
      generation: 0, notBefore: null, exhausted: false,
      batchCount: 0, objectCount: 0, totalBytes: 0, chainSha256: null, nextCursor: { scan: 0, after: null }, attested: false }));
    await expect(readSourceDeletionInventoryProgress(sha("a")))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_PROGRESS_INVALID" });
    await expect(readSourceDeletionInventoryProgress("not-a-digest"))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_PROGRESS_INVALID" });
  });

  it("sends exactly the batch and accepts only a matching recorded or replayed answer", async () => {
    request.mockResolvedValueOnce(Response.json({ status: "recorded", batchIndex: 0, objectCount: 1 }));
    await expect(recordSourceDeletionInventoryBatch(batch)).resolves.toEqual({ ok: true, status: "recorded" });
    expect(request.mock.calls[0]![1]).toBe("/rest/v1/rpc/record_source_deletion_inventory_batch");
    expect(JSON.parse(request.mock.calls[0]![2].body)).toMatchObject({
      p_deletion_id: sha("a"), p_generation: 0, p_batch_index: 0, p_prev_chain_sha256: null, p_chain_sha256: sha("e"),
      p_objects: [{ key: "quarantine/pilot-acme01/doc/source", sha256: sha("c"), sizeBytes: 5 }] });

    request.mockResolvedValueOnce(Response.json({ status: "replayed", batchIndex: 0, objectCount: 1 }));
    await expect(recordSourceDeletionInventoryBatch(batch)).resolves.toEqual({ ok: true, status: "replayed" });

    request.mockResolvedValueOnce(Response.json({ status: "recorded", batchIndex: 3, objectCount: 1 }));
    await expect(recordSourceDeletionInventoryBatch(batch)).resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_BATCH_INVALID" });
    request.mockResolvedValueOnce(new Response("{}", { status: 400 }));
    await expect(recordSourceDeletionInventoryBatch(batch)).resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED" });
  });

  it("restarts a scan, or ends it at once for a structural refusal, and reads the answer strictly", async () => {
    request.mockResolvedValueOnce(Response.json({ status: "restarted", generation: 1, notBefore: "2026-11-30T12:10:00Z" }));
    await expect(restartSourceDeletionInventory(sha("a"), 0, "SOURCE_INVENTORY_CHANGED_DURING_SCAN"))
      .resolves.toEqual({ ok: true, status: "restarted", generation: 1, notBefore: "2026-11-30T12:10:00Z" });
    expect(JSON.parse(request.mock.calls[0]![2].body)).toEqual({
      p_deletion_id: sha("a"), p_expected_generation: 0, p_code: "SOURCE_INVENTORY_CHANGED_DURING_SCAN", p_terminal: false });

    request.mockResolvedValueOnce(Response.json({ status: "exhausted", generation: 5, notBefore: "2026-11-30T12:00:00Z" }));
    await expect(restartSourceDeletionInventory(sha("a"), 0, "SOURCE_INVENTORY_OBJECT_LIMIT", true))
      .resolves.toMatchObject({ ok: true, status: "exhausted", generation: 5 });
    expect(JSON.parse(request.mock.calls[1]![2].body)).toMatchObject({ p_terminal: true, p_code: "SOURCE_INVENTORY_OBJECT_LIMIT" });

    // A restart that claims generation 5, or an exhausted answer for another generation, is not believed.
    request.mockResolvedValueOnce(Response.json({ status: "restarted", generation: 5, notBefore: "2026-11-30T12:10:00Z" }));
    await expect(restartSourceDeletionInventory(sha("a"), 0, "SOURCE_INVENTORY_LIST_CHANGED"))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_RESTART_INVALID" });
    request.mockResolvedValueOnce(Response.json({ status: "exhausted", generation: 2, notBefore: null }));
    await expect(restartSourceDeletionInventory(sha("a"), 0, "SOURCE_INVENTORY_LIST_CHANGED"))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_RESTART_INVALID" });
    await expect(restartSourceDeletionInventory(sha("a"), 0, "lower case")).resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_RESTART_INVALID" });
  });

  it("refuses a malformed batch before any call", async () => {
    for (const bad of [
      { ...batch, objects: [] },
      { ...batch, batchIndex: 1 },
      { ...batch, prevChainSha256: sha("f") },
      { ...batch, chainSha256: "nope" },
      { ...batch, objects: Array.from({ length: 129 }, (_, i) => ({ ...batch.objects[0]!, key: `k${i}` })) },
    ]) {
      await expect(recordSourceDeletionInventoryBatch(bad)).resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_BATCH_INVALID" });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("seals with the full counts and accepts a count past the single attestation's 512", async () => {
    request.mockResolvedValueOnce(Response.json({ status: "recorded", manifestSha256: sha("9"), artifactCount: 555 }));
    await expect(finalizeSourceDeletionInventoryBatches({
      deletionId: sha("a"), generation: 0, batchCount: 18, objectCount: 555, chainSha256: sha("e"), worldObjectKeys: [] }))
      .resolves.toEqual({ ok: true, attestation: { status: "recorded", manifestSha256: sha("9"), artifactCount: 555 } });
    expect(request.mock.calls[0]![1]).toBe("/rest/v1/rpc/finalize_source_deletion_inventory_batches");
    expect(JSON.parse(request.mock.calls[0]![2].body)).toEqual({
      p_deletion_id: sha("a"), p_generation: 0, p_batch_count: 18, p_object_count: 555, p_chain_sha256: sha("e"), p_world_object_keys: [] });

    request.mockResolvedValueOnce(Response.json({ status: "recorded", manifestSha256: sha("9"), artifactCount: 20001 }));
    await expect(finalizeSourceDeletionInventoryBatches({
      deletionId: sha("a"), generation: 0, batchCount: 1, objectCount: 5, chainSha256: sha("e"), worldObjectKeys: [] }))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_ATTESTATION_INVALID" });
    await expect(finalizeSourceDeletionInventoryBatches({
      deletionId: sha("a"), generation: 0, batchCount: 0, objectCount: 5, chainSha256: sha("e"), worldObjectKeys: [] }))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_ATTESTATION_INVALID" });
  });
});

const sql = readFileSync("../supabase/migrations/20261130012000_source_deletion_inventory_batches.sql", "utf8")
  .replace(/\r\n/g, "\n").replace(/^\s*--.*$/gm, "");

describe("batched inventory migration (WO-LI-3)", () => {
  it("is expand-only: it replaces and alters nothing that already exists, but the candidate read", () => {
    // The one deliberate replacement: the candidate read gains the exhausted-scan exclusion.
    expect(sql.match(/create or replace/gi)).toHaveLength(1);
    expect(sql).toMatch(/create or replace function public\.source_deletion_inventory_candidate\(\)/);
    expect(sql).not.toMatch(/\balter table\b[^;]*source_deletion_(tombstones|objects|receipts|inventory_attestations|worker_failures)/i);
    expect(sql).not.toMatch(/\bdrop (function|table|trigger|constraint)\b/i);
    expect(sql).not.toMatch(/claim_source_deletion_sweep|finalize_source_deletion_object|begin_source_deletion_object/);
  });

  it("writes only through service-role-only security-definer functions", () => {
    expect(sql).toMatch(/revoke all on public\.source_deletion_inventory_scans,\s+public\.source_deletion_inventory_batches,\s+public\.source_deletion_inventory_batch_objects\s+from public, anon, authenticated, service_role/);
    expect(sql).toMatch(/grant select on public\.source_deletion_inventory_scans,\s+public\.source_deletion_inventory_batches,\s+public\.source_deletion_inventory_batch_objects\s+to service_role/);
    expect(sql.match(/security definer\s+set search_path = ''/g)?.length).toBe(7);
    // The candidate read keeps its service-role-only grants, restated in this file.
    expect(sql).toMatch(/revoke all on function public\.source_deletion_inventory_candidate\(\) from public, anon, authenticated;\ngrant execute on function public\.source_deletion_inventory_candidate\(\) to service_role;/);
    expect(sql).toMatch(/revoke all on function public\.source_deletion_inventory_batch_gate\(text\)/);
    expect(sql).toMatch(/grant execute on function[^;]+to service_role/);
    expect(sql).not.toMatch(/grant execute on function public\.source_deletion_inventory_batch_gate/);
    expect(sql).not.toMatch(/\bto (anon|authenticated)\b/);
  });

  it("repeats every check of the single attestation for every batch and for the seal", () => {
    const gate = sql.match(/create function public\.source_deletion_inventory_batch_gate[\s\S]+?\n\$\$;/)![0];
    for (const code of ["TOMBSTONE_MISSING", "NOT_ELIGIBLE", "SOURCE_LEGAL_HOLD_ACTIVE", "SOURCE_LEGAL_HOLD_STATE_UNKNOWN", "NOT_QUIESCENT"]) {
      expect(gate).toContain(code);
    }
    expect(gate).toMatch(/pg_advisory_xact_lock[\s\S]+tavonel\.source_legal_hold\.v1/);
    expect(sql.match(/:= public\.source_deletion_inventory_batch_gate\(/g)?.length).toBe(2);
    const record = sql.match(/create function public\.record_source_deletion_inventory_batch[\s\S]+?\n\$\$;/)![0];
    expect(record).toContain("SOURCE_DELETION_INVENTORY_OBJECT_OUT_OF_SCOPE");
    expect(record).toContain("SOURCE_DELETION_INVENTORY_BATCH_CONFLICT");
    expect(record).toContain("SOURCE_DELETION_INVENTORY_BATCH_OUT_OF_ORDER");
    expect(record).toContain("SOURCE_DELETION_INVENTORY_CHAIN_MISMATCH");
    expect(record).toContain("SOURCE_DELETION_INVENTORY_TOTAL_LIMIT");
    // The scope is the deletion's own document prefixes or its re-derived World keys, never a caller list.
    expect(record).toMatch(/source_deletion_affected_worlds\(v_tombstone\.deletion_id\)/);
    expect(record).not.toMatch(/\blike\s+'(quarantine|immutable)/);
  });

  it("keeps the current attestation's quiescence predicate, including an open artifact publication", () => {
    const latest = readFileSync("../supabase/migrations/20260930013000_compile_artifact_provenance.sql", "utf8")
      .replace(/\r\n/g, "\n");
    const flat = (text: string) => text.replace(/\s+/g, " ");
    // The block the current attestation refuses on, taken from the latest definition, verbatim.
    const attest = latest.slice(latest.indexOf("create or replace function public.attest_source_deletion_inventory"));
    const predicate = attest.match(/if exists \(\n\s+select 1 from public\.foundation_compute_reservations r[\s\S]+?\) then\n\s+raise exception 'SOURCE_DELETION_INVENTORY_NOT_QUIESCENT'/)![0];
    const gate = sql.match(/create function public\.source_deletion_inventory_batch_gate[\s\S]+?\n\$\$;/)![0];
    expect(predicate).toContain("source_deletion_publication_open(v_tombstone.workspace_key, v_document_ids)");
    expect(flat(gate)).toContain(flat(predicate));
  });

  it("offers every deletion the previous candidate read did, except one whose scan was ended", () => {
    const body = (text: string) => text.replace(/\r\n/g, "\n").replace(/^\s*--.*$/gm, "")
      .match(/create or replace function public\.source_deletion_inventory_candidate\(\)[\s\S]+?\n\$\$;/)![0];
    const previous = body(readFileSync("../supabase/migrations/20260930013000_compile_artifact_provenance.sql", "utf8"));
    const current = body(sql);
    const exclusion = `       and not exists (
         select 1 from public.source_deletion_inventory_scans x
          where x.deletion_id = t.deletion_id and x.exhausted
       )
`;
    expect(current).toContain(exclusion);
    // Nothing else moved: with the exclusion taken out it is the previous body, byte for byte.
    expect(current.replace(exclusion, "").replace(/\n+/g, "\n")).toBe(previous.replace(/\n+/g, "\n"));
  });

  it("restarts under a new generation, bounded, without deleting what was recorded", () => {
    const restart = sql.match(/create function public\.restart_source_deletion_inventory[\s\S]+?\n\$\$;/)![0];
    expect(restart).toContain("SOURCE_DELETION_INVENTORY_ALREADY_ATTESTED");
    expect(restart).toMatch(/v_generation = 4 or p_terminal[\s\S]+values \(p_deletion_id, 5, p_code/);
    expect(restart).toMatch(/make_interval\(mins => 10 \* \(v_generation \+ 1\)\)/);
    expect(sql).not.toMatch(/\bdelete from\b/i);
    expect(sql).not.toMatch(/\bupdate public\./i);
    const record = sql.match(/create function public\.record_source_deletion_inventory_batch[\s\S]+?\n\$\$;/)![0];
    expect(record).toContain("GENERATION_STALE");
    expect(record).toContain("RESCAN_BACKOFF");
    expect(sql.match(/create function public\.finalize_source_deletion_inventory_batches[\s\S]+?\n\$\$;/)![0])
      .toContain("GENERATION_STALE");
  });

  it("enqueues for the existing purge only inside the seal, after every count and the chain match", () => {
    const record = sql.match(/create function public\.record_source_deletion_inventory_batch[\s\S]+?\n\$\$;/)![0];
    const finalize = sql.match(/create function public\.finalize_source_deletion_inventory_batches[\s\S]+?\n\$\$;/)![0];
    expect(record).not.toContain("enqueue_source_deletion_object");
    expect(record).not.toContain("insert into public.source_deletion_inventory_attestations");
    const enqueue = finalize.indexOf("perform public.enqueue_source_deletion_object");
    expect(enqueue).toBeGreaterThan(0);
    expect(finalize.indexOf("BATCH_COUNT_MISMATCH")).toBeLessThan(enqueue);
    expect(finalize.indexOf("CHAIN_MISMATCH")).toBeLessThan(enqueue);
    expect(finalize.indexOf("WORLD_KEYS_MISMATCH")).toBeLessThan(enqueue);
    expect(enqueue).toBeLessThan(finalize.indexOf("insert into public.source_deletion_inventory_attestations"));
    expect(finalize).toContain("SOURCE_DELETION_INVENTORY_ATTESTATION_CONFLICT");
    expect(finalize).toContain("'complete_r2_prefix_inventory_v1'");
    expect(finalize).toMatch(/order by o\.object_key collate "C"/);
  });
});
