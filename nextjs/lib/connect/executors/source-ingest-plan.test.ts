import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTAKE_APPROVAL_ROLLOUT_ENABLED } from "../../intake-approval-rollout";
import { PROPOSAL_EXECUTORS, type ProposalActor, type ProposalRow } from "../../change-proposals";
import { makeFakeIngestStore, type FakeIngestStore } from "../../ingest-plans-fake-store";
import { createIngestPlan, issueIngestQuote, parseSubmittedPlan, type Deps } from "../../ingest-plans";
import type { BridgePrincipal } from "../../bridge-auth";
import { CONNECT_CONSENT_TEXT_VERSION } from "../consent";
import { parseSourceIngestPlanInput, makeSourceIngestPlanExecutor } from "./source-ingest-plan";

/*
  WO-CN-06: the `source_ingest_plan` executor, written to the registry contract and not registered. The first assertion is the
  repository's rule for executor suites: the intake approval rollout is a separate switch and stays off here.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const T0 = new Date("2026-12-06T12:00:00.000Z");
const consents = { textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: true, cloud_ocr: true, local_only_items: false };
const actor: ProposalActor = { kind: "session", workspaceKey: WS, userId: USER, authorizationRevision: 1 };
const deps = (): Partial<Deps> => ({ now: () => T0, pricingFingerprint: async () => "pricing-fp-1", allowance: async () => ({ ok: true as const, pagesLeft: 100_000, revision: "rev-1" }) });
const bridge: BridgePrincipal = {
  kind: "bridge", credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 1, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false, validUntil: "2026-12-20T12:00:00+00:00",
  envelope: { maxFiles: 100, maxTotalBytes: 10 ** 9, maxCredits: 100_000, maxCreditsPerPlan: 50_000 }, used: { files: 0, totalBytes: 0, credits: 0 },
};
const item = (itemId: string) => ({ itemId, mime: "application/pdf", bytes: 50_000, claimedPages: 10, claimedBasis: "pdf_page_tree", route: "cloud_native", skipReason: null, folderOrder: 0 });
const row = (input: unknown): ProposalRow => ({ proposal_id: "proposal-0001", workspace_key: WS, collection_id: null, action_type: "source_ingest_plan", input, input_sha256: "x", evidence_ids: [],
  state: "pending", expires_at: "2026-12-07T12:00:00Z", created_at: "2026-12-06T12:00:00Z", decided_at: null, binding_kind: "source_inventory", principal_kind: "person", principal_id: USER,
  agent_grant_id: null, decided_by: null, expected_manifest_digest: "x", idempotency_key: "k", receipt: null, agent_client_label: null, agent_grantor_email: null } as unknown as ProposalRow);

let fake: FakeIngestStore;
const executor = makeSourceIngestPlanExecutor(deps());
beforeEach(() => {
  expect(INTAKE_APPROVAL_ROLLOUT_ENABLED).toBe(false);
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://executor-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
  fake = makeFakeIngestStore({ workspaceKey: WS, grantId: GRANT, userId: USER });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => fake.answer(String(input).split("/rest/v1/rpc/")[1] ?? "", init?.body ? JSON.parse(String(init.body)) : {})));
});
afterEach(() => { vi.unstubAllGlobals(); delete process.env.NEXT_PUBLIC_SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY; });

async function proposedPlan() {
  const created = await createIngestPlan(bridge, parseSubmittedPlan({ clientKey: "client-key-0001", localEngineInstalled: false, items: [item("a1"), item("a2")] })!);
  if (!created.ok) throw new Error("setup");
  const quoted = await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: null, userId: USER, consents, deps: deps() });
  if (!quoted.ok) throw new Error("setup");
  return { planId: created.planId, digest: quoted.quote.digest };
}

describe("the executor against the registry contract", () => {
  it("is not registered: the registry knows nothing of it until CN-INT", () => {
    expect(Object.keys(PROPOSAL_EXECUTORS)).not.toContain("source_ingest_plan");
  });

  it("parses exact keys only, with the plan id, the digest, the consents and the approval", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const planId = "49999999-a3cc-4a09-b92d-9c86b58901a1";
    expect(parseSourceIngestPlanInput({ planId, quoteDigest: digest, consents, approve: { mode: "all" } })).toEqual({ planId, quoteDigest: digest, consents, approve: { mode: "all" } });
    expect(parseSourceIngestPlanInput({ planId, quoteDigest: digest, consents, approve: { mode: "subset", itemIds: ["a1"] } })).not.toBeNull();
    for (const bad of [
      null, {}, [], { planId, quoteDigest: digest, consents }, { planId, quoteDigest: digest, consents, approve: { mode: "all" }, extra: 1 }, { planId: "nope", quoteDigest: digest, consents, approve: { mode: "all" } },
      { planId, quoteDigest: "sha256:zz", consents, approve: { mode: "all" } }, { planId, quoteDigest: digest, consents: { ...consents, textVersion: "old" }, approve: { mode: "all" } },
      { planId, quoteDigest: digest, consents, approve: { mode: "subset", itemIds: [] } }, { planId, quoteDigest: digest, consents, approve: { mode: "subset", itemIds: ["a1", "a1"] } },
      { planId, quoteDigest: digest, consents, approve: { mode: "subset", itemIds: ["../x"] } }, { planId, quoteDigest: digest, consents, approve: { mode: "all", itemIds: ["a1"] } },
    ]) expect(executor.parse(bad), JSON.stringify(bad)).toBeNull();
  });

  it("documentsOf is [] (nothing is uploaded yet) and the preview is pure, with counts and route names and nothing that names a file", () => {
    const input = parseSourceIngestPlanInput({ planId: "49999999-a3cc-4a09-b92d-9c86b58901a1", quoteDigest: `sha256:${"a".repeat(64)}`, consents, approve: { mode: "subset", itemIds: ["a1", "a2"] } })!;
    expect(executor.documentsOf(input)).toEqual([]);
    const preview = executor.previewOf(input);
    expect(preview).toEqual({ planId: input.planId, mode: "subset", subsetItems: 2, routes: ["cloud_native", "cloud_ocr"], textVersion: CONNECT_CONSENT_TEXT_VERSION });
    expect(executor.previewOf(input)).toEqual(preview);
    expect(JSON.stringify(preview)).not.toMatch(/"a1"|"a2"|sha256/);
    expect(executor.bindingKind).toBe("source_inventory");
  });

  it("prepare binds to the issued digest, and refuses a digest nobody was shown, a plan that is not proposed and another workspace's plan", async () => {
    const { planId, digest } = await proposedPlan();
    const raw = { planId, quoteDigest: digest, consents, approve: { mode: "all" } };
    expect(await executor.prepare(actor, raw, [])).toMatchObject({ ok: true, bindingDigest: digest, collectionId: null, evidenceIds: [] });
    expect(await executor.prepare(actor, { ...raw, quoteDigest: `sha256:${"b".repeat(64)}` }, [])).toMatchObject({ ok: false, code: "PROPOSAL_BASE_NOT_HEAD", status: 409 });
    expect(await executor.prepare(actor, raw, ["doc-1"])).toMatchObject({ ok: false, code: "PROPOSAL_REQUEST_INVALID", status: 400 });
    expect(await executor.prepare({ ...actor, workspaceKey: "pilot-other" }, raw, [])).toMatchObject({ ok: false, status: 404 });
    fake.rows.get(planId)!.state = "withdrawn";
    expect(await executor.prepare(actor, raw, [])).toMatchObject({ ok: false, code: "PROPOSAL_BASE_NOT_HEAD" });
  });

  it("preconditions refuse a revoked grant and a plan that is no longer open; the current binding is the issued digest", async () => {
    const { planId, digest } = await proposedPlan();
    const input = parseSourceIngestPlanInput({ planId, quoteDigest: digest, consents, approve: { mode: "all" } })!;
    expect(await executor.currentBinding(actor, row(input), input)).toEqual({ ok: true, digest });
    expect(await executor.preconditions(actor, row(input), input)).toBeNull();
    fake.grant.live = false;
    expect(await executor.preconditions(actor, row(input), input)).toMatchObject({ ok: false, code: "GRANT_REVOKED" });
    fake.grant.live = true;
    fake.rows.get(planId)!.expired = true;
    expect(await executor.preconditions(actor, row(input), input)).toMatchObject({ ok: false, code: "PROPOSAL_BASE_NOT_HEAD" });
  });

  it("run approves through the same single-use step the web route takes, with the proposal id as the idempotency key", async () => {
    const { planId, digest } = await proposedPlan();
    const input = parseSourceIngestPlanInput({ planId, quoteDigest: digest, consents, approve: { mode: "subset", itemIds: ["a1"] } })!;
    const ctx = { request: new Request("https://tavonel.test/x"), actor, row: row(input), input };
    const first = await executor.run(ctx);
    expect(first).toMatchObject({ ok: true, planId, approvedFiles: 1, heldItems: 1, replayed: false });
    expect(executor.resultRef(first as never)).toEqual({ planId, approvedFiles: 1, heldItems: 1, routes: ["cloud_native"] });
    const again = await executor.run(ctx);
    expect(again).toMatchObject({ ok: true, approvedFiles: 1, replayed: true });
    expect(fake.grant.usedFiles).toBe(1);
    const other = await executor.run({ ...ctx, row: { ...ctx.row, proposal_id: "proposal-0002" } });
    expect(other).toMatchObject({ ok: false, code: "QUOTE_STALE" });
  });
});
