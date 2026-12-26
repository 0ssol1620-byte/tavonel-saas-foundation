/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies */
import { describe, expect, it } from "vitest";
import { handleWorkflowRpc } from "./workflow-mcp-tools";
import { DOC_A, DOC_B, JOB_ID, OTHER_USER, USER, WORKSPACE_EPOCH, WS, call, makeDeps, principal, structured } from "./workflow-mcp-testkit";

const who = (over = {}) => principal(over);
const planArgs = (over = {}) => ({ purpose: "Support wiki for the help desk", mode: "hosted", scope_handles: [DOC_A, DOC_B], ...over });

async function planned(harness = makeDeps()) {
  const outcome = await handleWorkflowRpc(harness.deps, who(), call("plan_knowledge_setup", planArgs()));
  const plan = structured(outcome);
  return { ...harness, plan, planId: plan.data.plan_id as string, planDigest: plan.data.plan_digest as string };
}
/** The person approves in the trusted UI (test double); the model gets only the receipt id and quote id. */
async function approved(harness: Awaited<ReturnType<typeof planned>>, over: Record<string, unknown> = {}) {
  const minted = await harness.fakeTrustedApprovalUi({ principal: { workspaceKey: WS, userId: USER, authorizationRevision: 7 }, planId: harness.planId, quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600, ...over });
  if (!minted.ok) throw new Error("mint failed " + minted.code);
  return minted.approval_receipt_id;
}
const compileArgs = (harness: { planDigest: string }, receipt: string, over = {}) => ({ plan_digest: harness.planDigest, quote_id: "quote-1", approval_receipt_id: receipt, idempotency_key: "idem-key-0001", ...over });

describe("MCP handshake", () => {
  it("negotiates the protocol version and declares tools only", async () => {
    const { deps } = makeDeps();
    const outcome = await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    expect(outcome.status).toBe(200);
    expect((outcome.body as any).result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "tavonel-workflow" } });
    expect(Object.keys((outcome.body as any).result.capabilities)).toEqual(["tools"]);
  });
  it("answers its newest version to an unknown one, and answers ping", async () => {
    const { deps } = makeDeps();
    const init = await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect((init.body as any).result.protocolVersion).toBe("2025-06-18");
    expect((await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 2, method: "ping" })).body).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });
  it("lists only the tools the granted scopes can call, with schemas and annotations", async () => {
    const { deps } = makeDeps();
    const all = await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const tools = (all.body as any).result.tools as Array<{ name: string; inputSchema: unknown; annotations: { readOnlyHint: boolean } }>;
    expect(tools.map((tool) => tool.name).sort()).toEqual(["discover_capabilities", "get_job_status", "plan_knowledge_setup", "request_cancel", "request_compile"]);
    for (const tool of tools) expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    const readOnly = await handleWorkflowRpc(deps, who({ scopes: ["job:read"] }), { jsonrpc: "2.0", id: 4, method: "tools/list" });
    expect(((readOnly.body as any).result.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["get_job_status"]);
  });
  it("answers an unknown method and an unknown tool with JSON-RPC errors, not envelopes", async () => {
    const { deps } = makeDeps();
    expect(((await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 5, method: "resources/list" })).body as any).error.code).toBe(-32601);
    expect(((await handleWorkflowRpc(deps, who(), call("drop_database", {}))).body as any).error.code).toBe(-32602);
  });
  it("does not require elicitation, tasks or sampling from the host", async () => {
    const { deps } = makeDeps();
    const init = await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    expect(init.status).toBe(200);
  });
});

describe("scopes", () => {
  it("refuses a call whose scope the token lacks, naming the missing scope", async () => {
    const { deps, fake } = makeDeps();
    const outcome = await handleWorkflowRpc(deps, who({ scopes: ["knowledge:discover"] }), call("request_cancel", { job_id: JOB_ID, idempotency_key: "idem-key-0001" }));
    expect(outcome).toMatchObject({ status: 403, scopeNeeded: "job:cancel" });
    expect((outcome.body as any).error.message).toBe("API_SCOPE_REQUIRED");
    expect(fake.calls.cancel).toHaveLength(0);
  });
  it.each(["plan_knowledge_setup", "request_compile", "get_job_status", "request_cancel", "discover_capabilities"])("%s needs its own scope", async (name) => {
    const { deps } = makeDeps();
    const outcome = await handleWorkflowRpc(deps, who({ scopes: [] }), call(name, {}));
    expect(outcome.status).toBe(403);
  });
});

describe("discover_capabilities", () => {
  it("states supported modes, per-operation support, limits and the polling fallback", async () => {
    const { deps } = makeDeps();
    const body = structured(await handleWorkflowRpc(deps, who(), call("discover_capabilities", { host_capabilities: ["structured_output"] })));
    expect(body).toMatchObject({ state: "ok", code: "OK", retryable: false, policy_epoch: 7 });
    expect(body.data.supported_modes).toEqual(["hosted"]);
    const ops = Object.fromEntries((body.data.operations as Array<{ name: string; supported: boolean; code?: string }>).map((op) => [op.name, op]));
    expect(ops.request_compile.supported).toBe(true);
    expect(ops.scan_sources).toMatchObject({ supported: false, code: "NOT_SUPPORTED" });
    expect(ops.request_activation).toMatchObject({ supported: false, code: "NOT_SUPPORTED" });
    expect(body.data.limits).toMatchObject({ max_documents_per_plan: 12, plan_ttl_seconds: 3600 });
    expect(body.data.polling).toMatchObject({ tool: "get_job_status", push_required: false });
    expect(body.data.approval).toMatchObject({ channel: "trusted_workspace_ui", model_can_approve: false });
    expect(body.data.missing_capabilities).toContain("local_mode");
  });
  it("rejects a malformed host_capabilities argument", async () => {
    const { deps } = makeDeps();
    const body = structured(await handleWorkflowRpc(deps, who(), call("discover_capabilities", { host_capabilities: "everything" })));
    expect(body).toMatchObject({ state: "refused", code: "INPUT_INVALID" });
  });
  it("never echoes the workspace, user or token in its answer", async () => {
    const { deps } = makeDeps();
    const text = JSON.stringify(await handleWorkflowRpc(deps, who(), call("discover_capabilities", {})));
    for (const secret of [WS, USER, "tok-1"]) expect(text).not.toContain(secret);
  });
});

describe("plan_knowledge_setup (draft only)", () => {
  it("names the approval screen for this plan, in full when the server knows its origin", async () => {
    const { deps } = makeDeps();
    const plan = structured(await handleWorkflowRpc({ ...deps, origin: "https://example.test" }, who(), call("plan_knowledge_setup", planArgs())));
    const { plan_id: id, approval_path: path, approval_url: url, next_step: next } = plan.data;
    expect(path).toBe(`/approvals/workflow#plan=${id}`);
    expect(url).toBe(`https://example.test${path}`);
    expect(next).toContain(url);
    // The screen's own fragment reader (app/approvals/workflow/page.tsx) takes the whole id back.
    expect(/(?:^#|&)plan=([A-Za-z0-9_.-]{1,4096})/.exec(new URL(url).hash)?.[1]).toBe(id);
    const bare = structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs())));
    expect(bare.data.approval_path).toContain("/approvals/workflow#plan=wfplan_");
    expect(bare.data).not.toHaveProperty("approval_url");
  });
  it("declares the approval fields in its output schema, and requires only what every answer has", async () => {
    const { deps } = makeDeps();
    const listed = await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 9, method: "tools/list" });
    const tools = (listed.body as any).result.tools as Array<{ name: string; outputSchema?: any }>;
    expect(tools.filter((tool) => tool.outputSchema).map((tool) => tool.name)).toEqual(["plan_knowledge_setup"]);
    const schema = tools.find((tool) => tool.outputSchema)!.outputSchema;
    expect(Object.keys(schema.properties.data.properties)).toEqual(expect.arrayContaining(["approval_path", "approval_url"]));
    const good = structured(await handleWorkflowRpc({ ...deps, origin: "https://example.test" }, who(), call("plan_knowledge_setup", planArgs())));
    for (const key of schema.properties.data.required) expect(good.data).toHaveProperty(key);
    for (const key of Object.keys(good.data)) expect(schema.properties.data.properties).toHaveProperty(key);
    const refused = structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs({ mode: "local" }))));
    for (const answer of [good, refused]) for (const key of schema.required) expect(answer).toHaveProperty(key);
  });
  it("returns a plan id, a digest and the decisions only a person can make", async () => {
    const { plan, fake } = await planned();
    expect(plan).toMatchObject({ state: "draft", code: "PLAN_DRAFTED", policy_epoch: 7 });
    expect(plan.data.plan_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(plan.data.plan_id).toMatch(/^wfplan_/);
    expect(plan.data.missing_decisions).toEqual(expect.arrayContaining(["human_approval", "cost_cap"]));
    expect(fake.calls.checkSources[0]).toMatchObject({ ids: [DOC_A, DOC_B].sort() });
    expect(fake.calls.enqueue).toHaveLength(0);
  });
  it("is deterministic for the same scope and different for another", async () => {
    const one = await planned();
    const two = await planned();
    const other = structured(await handleWorkflowRpc(one.deps, who(), call("plan_knowledge_setup", planArgs({ scope_handles: [DOC_A] }))));
    expect(two.planDigest).toBe(one.planDigest);
    expect(other.data.plan_digest).not.toBe(one.planDigest);
  });
  it("answers not_supported for local mode and for more than one compile's worth of sources", async () => {
    const { deps } = makeDeps();
    const local = structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs({ mode: "local" }))));
    expect(local).toMatchObject({ state: "not_supported", code: "MODE_NOT_SUPPORTED", missing_capability: "local_mode", retryable: false });
    const ids = Array.from({ length: 13 }, (_, index) => `1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d${String(index).padStart(2, "0")}`);
    const wide = structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs({ scope_handles: ids }))));
    expect(wide).toMatchObject({ state: "not_supported", code: "CORPUS_PLAN_NOT_SUPPORTED" });
  });
  it("refuses sources the principal cannot compile, with the source check's own code", async () => {
    const { deps } = makeDeps({}, { async checkSources() { return { ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED", retryable: false }; } });
    const body = structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs())));
    expect(body).toMatchObject({ state: "refused", code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect(body.data).toBeUndefined();
  });
  it("reports a failing source check as unavailable and retryable, never as success", async () => {
    const { deps } = makeDeps({}, { async checkSources() { return { ok: false, code: "COMPILE_JOB_STORE_READ_FAILED", retryable: true }; } });
    expect(structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs())))).toMatchObject({ state: "unavailable", retryable: true });
  });
  it.each([
    ["actor", { actor: "someone-else" }], ["tenant", { tenant: "pilot-beta" }], ["workspace_key", { workspace_key: "pilot-beta" }],
    ["cost cap", { cost_cap: 1_000_000 }], ["approval", { approval: "yes" }], ["path", { path: "C:\\Users\\x" }], ["url", { url: "https://evil.test" }],
  ])("refuses a model-supplied %s", async (_name, extra) => {
    const { deps, fake } = makeDeps();
    const body = structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs(extra))));
    expect(body).toMatchObject({ state: "refused", code: "AUTHORITY_FIELD_REFUSED" });
    expect(fake.calls.checkSources).toHaveLength(0);
  });
  it.each([["absolute path as a handle", ["/etc/passwd"]], ["traversal", ["../x"]], ["empty", []], ["not strings", [1]]])("refuses %s in scope_handles", async (_n, handles) => {
    const { deps } = makeDeps();
    expect(structured(await handleWorkflowRpc(deps, who(), call("plan_knowledge_setup", planArgs({ scope_handles: handles }))))).toMatchObject({ state: "refused", code: "INPUT_INVALID" });
  });
  it("does not put the plan's document ids or workspace into the digest-visible output", async () => {
    const { plan } = await planned();
    const text = JSON.stringify(plan);
    for (const secret of [DOC_A, DOC_B, WS, USER]) expect(text).not.toContain(secret);
  });
});

describe("request_compile: approved request -> job port (against the adapter contract double, not a durable store)", () => {
  it("accepts an approved request and enqueues exactly the approved scope", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
    expect(body).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED", retryable: false, policy_epoch: 7 });
    expect(body.job_id).toMatch(/^cjob-[a-f0-9]{32}$/);
    expect(harness.fake.calls.enqueue).toHaveLength(1);
    expect(harness.fake.calls.enqueue[0]).toMatchObject({ ids: [DOC_A, DOC_B].sort() });
    expect(harness.fake.jobs.has(body.job_id)).toBe(true);
  });
  it("takes the actor, workspace and scope from the server, never from arguments", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt)));
    expect(harness.fake.calls.enqueue[0]).toMatchObject({ p: { workspaceKey: WS, userId: USER, authorizationRevision: 7 } });
  });
  it("refuses a call with no valid approval and creates no job", async () => {
    const harness = await planned();
    for (const receipt of ["wfapr_" + "x".repeat(40), "nope"]) {
      const body = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
      expect(body.state).toBe("refused");
      expect(["APPROVAL_INVALID", "INPUT_INVALID"]).toContain(body.code);
    }
    expect(harness.fake.calls.enqueue).toHaveLength(0);
  });
  it.each([
    ["another plan digest", { plan_digest: "sha256:" + "0".repeat(64) }, "APPROVAL_BINDING_MISMATCH"],
    ["another quote", { quote_id: "quote-9" }, "APPROVAL_BINDING_MISMATCH"],
  ])("refuses an approval bound to %s", async (_name, override, code) => {
    const harness = await planned();
    const receipt = await approved(harness);
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt, override))));
    expect(body).toMatchObject({ state: "refused", code });
    expect(harness.fake.calls.enqueue).toHaveLength(0);
  });
  it("refuses once the WORKSPACE policy epoch moved (membership or role changed since approval)", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    harness.epochs.bump(WS);
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
    expect(body).toMatchObject({ state: "refused", code: "POLICY_EPOCH_CHANGED", policy_epoch: 7 });
    expect(harness.fake.calls.enqueue).toHaveLength(0);
  });
  it("W35-08e: the member's own revision is not an epoch: it moving alone refuses nothing, the workspace epoch is what is compared", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    const body = structured(await handleWorkflowRpc(harness.deps, who({ authorizationRevision: 8 }), call("request_compile", compileArgs(harness, receipt))));
    expect(body).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
  });
  it("W35-08e: an epoch that cannot be read refuses (unavailable, retryable) and spends nothing", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    harness.epochs.outage();
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
    expect(body).toMatchObject({ state: "unavailable", code: "AUTHORITY_UNAVAILABLE", retryable: true });
    expect(harness.fake.calls.enqueue).toHaveLength(0);
    harness.epochs.outage(false);
    expect(structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))))).toMatchObject({ state: "accepted" });
  });
  it("refuses an expired approval", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    harness.advance(601_000);
    expect(structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))))).toMatchObject({ state: "refused", code: "APPROVAL_EXPIRED" });
  });
  it("refuses another user's approval as if it did not exist", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    const body = structured(await handleWorkflowRpc(harness.deps, who({ userId: OTHER_USER }), call("request_compile", compileArgs(harness, receipt))));
    expect(body).toMatchObject({ state: "refused", code: "APPROVAL_INVALID" });
  });
  it("uses an approval once: a second request with a new idempotency key is refused", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    const first = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
    const second = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt, { idempotency_key: "idem-key-0002" }))));
    expect(first.state).toBe("accepted");
    expect(second).toMatchObject({ state: "refused", code: "APPROVAL_CONSUMED" });
    expect(harness.fake.calls.enqueue).toHaveLength(1);
  });
  it("is idempotent: the same key and request replays the same job without a second enqueue", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    const args = compileArgs(harness, receipt);
    const first = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", args)));
    const again = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", args)));
    expect(again).toEqual(first);
    expect(harness.fake.calls.enqueue).toHaveLength(1);
  });
  it("answers conflict for the same key with a different request", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt)));
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt, { quote_id: "quote-2" }))));
    expect(body).toMatchObject({ state: "conflict", code: "IDEMPOTENCY_KEY_REUSED", retryable: false });
  });
  it("scopes idempotency to the principal: another user's identical key is independent", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt)));
    const body = structured(await handleWorkflowRpc(harness.deps, who({ userId: OTHER_USER }), call("request_compile", compileArgs(harness, receipt))));
    expect(body.code).toBe("APPROVAL_INVALID");
  });
  it("returns the approval to the person when the job store is down, and succeeds on retry", async () => {
    let fail = true;
    const harness = await planned(makeDeps({}, {
      async enqueue() {
        if (fail) return { ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED", retryable: true };
        return { ok: true, jobId: "cjob-" + "b".repeat(32), state: "preflight", created: true };
      },
    }));
    const receipt = await approved(harness);
    const args = compileArgs(harness, receipt);
    const down = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", args)));
    expect(down).toMatchObject({ state: "unavailable", code: "COMPILE_JOB_STORE_WRITE_FAILED", retryable: true });
    fail = false;
    const retry = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", args)));
    expect(retry).toMatchObject({ state: "accepted", job_id: "cjob-" + "b".repeat(32) });
  });
  it("reports a job-store refusal (workspace limit) as refused with its code and keeps the approval usable", async () => {
    let limit = true;
    const harness = await planned(makeDeps({}, {
      async enqueue() { return limit ? { ok: false, code: "COMPILE_JOB_WORKSPACE_LIMIT_REACHED", retryable: true } : { ok: true, jobId: "cjob-" + "c".repeat(32), state: "preflight", created: true }; },
    }));
    const receipt = await approved(harness);
    const args = compileArgs(harness, receipt);
    expect(structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", args)))).toMatchObject({ code: "COMPILE_JOB_WORKSPACE_LIMIT_REACHED", retryable: true });
    limit = false;
    expect(structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", args))).state).toBe("accepted");
  });
  it("treats an already-enqueued identical set as the same job (created:false), not an error", async () => {
    const harness = await planned(makeDeps({}, { async enqueue() { return { ok: true, jobId: "cjob-" + "d".repeat(32), state: "reading", created: false }; } }));
    const receipt = await approved(harness);
    expect(structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))))).toMatchObject({ state: "accepted", job_id: "cjob-" + "d".repeat(32), data: { created: false, job_state: "reading" } });
  });
  it.each([
    ["actor", { actor: "x" }], ["cost_cap", { cost_cap: 1 }], ["approval_token", { approval_token: "x" }], ["scope_handles", { scope_handles: ["x"] }], ["path", { path: "/x" }],
  ])("refuses a model-supplied %s and spends nothing", async (_n, extra) => {
    const harness = await planned();
    const receipt = await approved(harness);
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt, extra))));
    expect(body).toMatchObject({ state: "refused" });
    expect(harness.fake.calls.enqueue).toHaveLength(0);
    expect(structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt)))).state).toBe("accepted");
  });
});

/*
  Fault injection on the approval/idempotency doubles. The contract the real adapter (W35-08's interface) must meet:
  consuming an approval and creating the job are ONE unit with a recorded outcome. Here that is: the approval is
  spent when reserved and is never freed by time; it is given back only when the job was definitively not created;
  its recorded job id is handed back to the same idempotency scope; and a failure to RECORD an outcome never turns
  into a second job. The in-memory double proves the handler honours that contract; it does not prove a database does.
*/
describe("request_compile: a failure after the job exists never creates a second job", () => {
  const SECOND = 121_000;
  async function setup() {
    const harness = await planned();
    const receipt = await approved(harness);
    return { ...harness, receipt, args: compileArgs(harness, receipt) };
  }
  const fail = () => async () => { throw new Error("store down"); };

  it("commit fails after the enqueue: the caller still gets the accepted job, and the approval cannot make another", async () => {
    const h = await setup();
    h.deps.approvals = { ...h.deps.approvals, commit: fail() };
    const first = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    expect(first).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
    h.advance(SECOND);
    const other = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", { ...h.args, idempotency_key: "idem-key-0002" })));
    expect(other).toMatchObject({ state: "refused", code: "APPROVAL_CONSUMED" });
    expect(h.fake.calls.enqueue).toHaveLength(1);
  });
  it("commit fails, then the same key retries after the hold: it returns the first outcome, not a second job", async () => {
    const h = await setup();
    h.deps.approvals = { ...h.deps.approvals, commit: fail() };
    const first = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    h.advance(SECOND);
    const retry = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    expect(retry).toEqual(first);
    expect(h.fake.calls.enqueue).toHaveLength(1);
  });
  it("the idempotency record fails to complete: a retry with the same key gets the job the approval recorded", async () => {
    const h = await setup();
    h.deps.idempotency = { ...h.deps.idempotency, complete: fail() };
    const first = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    expect(first.state).toBe("accepted");
    h.advance(SECOND);
    const retry = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    expect(retry).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED", job_id: first.job_id });
    expect(h.fake.calls.enqueue).toHaveLength(1);
  });
  it("neither outcome can be recorded: the job exists, the approval stays spent, and a retry is refused rather than repeated", async () => {
    const h = await setup();
    h.deps.approvals = { ...h.deps.approvals, commit: fail() };
    h.deps.idempotency = { ...h.deps.idempotency, complete: fail() };
    const first = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    expect(first.state).toBe("accepted");
    h.advance(SECOND);
    const retry = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    expect(retry).toMatchObject({ state: "refused", code: "APPROVAL_CONSUMED" });
    expect(h.fake.calls.enqueue).toHaveLength(1);
  });
  it("a crash between reserve and enqueue (the effect never ran) also never frees the approval by time", async () => {
    const h = await setup();
    await h.deps.approvals.reserve(h.receipt, { workspaceKey: WS, userId: USER, planDigest: h.planDigest, quoteId: "quote-1", policyEpoch: WORKSPACE_EPOCH, now: h.now() });
    h.advance(10 * SECOND);
    const body = structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", h.args)));
    expect(body).toMatchObject({ state: "refused", code: "APPROVAL_CONSUMED" });
    expect(h.fake.calls.enqueue).toHaveLength(0);
  });
  it("releasing a definitively failed enqueue still lets the person retry (approval given back only then)", async () => {
    let fails = true;
    const h = await planned(makeDeps({}, { async enqueue() { return fails ? { ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED", retryable: true } : { ok: true, jobId: "cjob-" + "e".repeat(32), state: "preflight", created: true }; } }));
    const receipt = await approved(h);
    const args = compileArgs(h, receipt);
    expect((structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", args)))).state).toBe("unavailable");
    fails = false;
    expect((structured(await handleWorkflowRpc(h.deps, who(), call("request_compile", args)))).state).toBe("accepted");
  });
});

describe("get_job_status and the polling fallback", () => {
  async function withJob() {
    const harness = await planned();
    const receipt = await approved(harness);
    const accepted = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
    return { ...harness, jobId: accepted.job_id as string };
  }
  it("reports state, sequence, a unit census and held reasons without document ids", async () => {
    const harness = await withJob();
    harness.fake.jobs.get(harness.jobId)!.blocked = [{ kind: "security", reason: "ENCRYPTED_ARCHIVE" }, { kind: "input", reason: "UNSUPPORTED_TYPE" }];
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: harness.jobId })));
    expect(body).toMatchObject({ state: "ok", code: "OK", job_id: harness.jobId });
    expect(body.data).toMatchObject({ job_state: "preflight", sequence: 2, terminal: false, unit_census: { documents_total: 2, documents_ready: 0, blocked: 2 } });
    expect(body.data.held_reasons).toEqual([{ kind: "security", reason: "ENCRYPTED_ARCHIVE" }, { kind: "input", reason: "UNSUPPORTED_TYPE" }]);
    expect(body.data.next_poll_after_seconds).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain(DOC_A);
  });
  it("pages by a cursor bound to the job and the principal", async () => {
    const harness = await withJob();
    const first = structured(await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: harness.jobId })));
    expect(first.data.next_cursor).toMatch(/^wfcur_/);
    const next = structured(await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: harness.jobId, cursor: first.data.next_cursor })));
    expect(next.state).toBe("ok");
    expect(next.data.events).toEqual([]);
    const stolen = structured(await handleWorkflowRpc(harness.deps, who({ userId: OTHER_USER }), call("get_job_status", { job_id: harness.jobId, cursor: first.data.next_cursor })));
    expect(stolen).toMatchObject({ state: "refused", code: "CURSOR_INVALID" });
    const otherJob = structured(await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: JOB_ID, cursor: first.data.next_cursor })));
    expect(otherJob).toMatchObject({ state: "refused", code: "CURSOR_INVALID" });
    expect(structured(await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: harness.jobId, cursor: "wfcur_forged" })))).toMatchObject({ code: "CURSOR_INVALID" });
  });
  it("reauthorizes every poll: the job port sees the principal on each call", async () => {
    const harness = await withJob();
    await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: harness.jobId }));
    await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: harness.jobId }));
    const reads = harness.fake.calls.read as Array<{ p: { workspaceKey: string; userId: string; authorizationRevision: number } }>;
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const read of reads) expect(read.p).toMatchObject({ workspaceKey: WS, userId: USER, authorizationRevision: 7 });
  });
  it("answers an unknown job and another workspace's job identically (not_found), leaking nothing", async () => {
    const harness = await withJob();
    const unknown = structured(await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: JOB_ID })));
    const foreign = structured(await handleWorkflowRpc(harness.deps, who({ workspaceKey: "pilot-beta" }), call("get_job_status", { job_id: harness.jobId })));
    expect(unknown).toMatchObject({ state: "refused", code: "JOB_NOT_FOUND" });
    expect(foreign).toEqual(unknown);
  });
  it("flags a terminal job so a poller stops, and a settled one is never retryable work", async () => {
    const harness = await withJob();
    harness.fake.jobs.get(harness.jobId)!.state = "ready";
    const body = structured(await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: harness.jobId })));
    expect(body.data).toMatchObject({ job_state: "ready", terminal: true });
    expect(body.data.next_poll_after_seconds).toBeUndefined();
  });
  it("needs no push channel: initialize declares no server notifications", async () => {
    const { deps } = makeDeps();
    const init = await handleWorkflowRpc(deps, who(), { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect((init.body as any).result.capabilities.tools.listChanged).toBe(false);
    expect((init.body as any).result.capabilities.resources).toBeUndefined();
  });
});

describe("request_cancel", () => {
  async function withJob() {
    const harness = await planned();
    const receipt = await approved(harness);
    const accepted = structured(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
    return { ...harness, jobId: accepted.job_id as string };
  }
  const cancel = (jobId: string, key = "cancel-key-01") => call("request_cancel", { job_id: jobId, idempotency_key: key });
  it("cancels an owned job", async () => {
    const harness = await withJob();
    const body = structured(await handleWorkflowRpc(harness.deps, who(), cancel(harness.jobId)));
    expect(body).toMatchObject({ state: "accepted", code: "CANCEL_ACCEPTED", job_id: harness.jobId, data: { job_state: "cancelled", settlement_status: "not_assessed" } });
  });
  it("refuses a job the principal did not create, even in the same workspace", async () => {
    const harness = await withJob();
    const body = structured(await handleWorkflowRpc(harness.deps, who({ userId: OTHER_USER }), cancel(harness.jobId)));
    expect(body).toMatchObject({ state: "refused", code: "JOB_NOT_OWNED" });
    expect(harness.fake.calls.cancel).toHaveLength(0);
  });
  it("answers not_found for another workspace's job and unknown ids", async () => {
    const harness = await withJob();
    expect(structured(await handleWorkflowRpc(harness.deps, who({ workspaceKey: "pilot-beta" }), cancel(harness.jobId)))).toMatchObject({ state: "refused", code: "JOB_NOT_FOUND" });
    expect(structured(await handleWorkflowRpc(harness.deps, who(), cancel(JOB_ID)))).toMatchObject({ state: "refused", code: "JOB_NOT_FOUND" });
  });
  it("answers conflict for a job that already settled", async () => {
    const harness = await withJob();
    harness.fake.jobs.get(harness.jobId)!.state = "ready";
    expect(structured(await handleWorkflowRpc(harness.deps, who(), cancel(harness.jobId)))).toMatchObject({ state: "conflict", code: "COMPILE_JOB_ALREADY_SETTLED" });
  });
  it("is idempotent per key and conflicts on a reused key for another job", async () => {
    const harness = await withJob();
    const first = structured(await handleWorkflowRpc(harness.deps, who(), cancel(harness.jobId)));
    const again = structured(await handleWorkflowRpc(harness.deps, who(), cancel(harness.jobId)));
    expect(again).toEqual(first);
    expect(harness.fake.calls.cancel).toHaveLength(1);
    expect(structured(await handleWorkflowRpc(harness.deps, who(), cancel(JOB_ID)))).toMatchObject({ state: "conflict", code: "IDEMPOTENCY_KEY_REUSED" });
  });
});

describe("everything else is not_supported, machine readable", () => {
  it.each([
    "scan_sources", "classify_sources", "propose_ontology", "preview_ontology_change", "estimate_compile", "verify_world", "request_activation",
    "export_world", "import_world", "discover_worlds", "request_world_purchase", "prepare_world_submission", "request_world_sync",
  ])("%s", async (name) => {
    const { deps, fake } = makeDeps();
    const outcome = await handleWorkflowRpc(deps, who(), call(name, { idempotency_key: "idem-key-0001", anything: "ignored" }));
    expect(outcome.status).toBe(200);
    const body = structured(outcome);
    expect(body).toMatchObject({ state: "not_supported", code: "NOT_SUPPORTED", retryable: false, policy_epoch: 7 });
    expect(typeof body.safe_message).toBe("string");
    expect(typeof body.missing_capability).toBe("string");
    expect((outcome.body as any).result.isError).toBe(true);
    expect(Object.values(fake.calls).flat()).toHaveLength(0);
  });
  it("request_activation in particular never reaches the job store or any approval", async () => {
    const { deps, fake } = makeDeps();
    await handleWorkflowRpc(deps, who(), call("request_activation", { candidate_handle: "c", expected_parent_digest: "d", approval_receipt_id: "wfapr_x", idempotency_key: "idem-key-0001" }));
    expect(Object.values(fake.calls).flat()).toHaveLength(0);
  });
});

describe("envelope shape and secrecy", () => {
  it("every envelope carries state, code, safe_message, retryable and the current epoch", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    const outcomes = [
      call("discover_capabilities", {}), call("plan_knowledge_setup", planArgs()), call("get_job_status", { job_id: JOB_ID }),
      call("request_compile", compileArgs(harness, receipt)), call("scan_sources", {}),
    ];
    for (const message of outcomes) {
      const body = structured(await handleWorkflowRpc(harness.deps, who(), message));
      expect(Object.keys(body)).toEqual(expect.arrayContaining(["state", "code", "safe_message", "retryable", "policy_epoch"]));
    }
  });
  it("never reflects an exception's text: a throwing job port becomes a constant unavailable envelope", async () => {
    const harness = await planned(makeDeps({}, { async read() { throw new Error("secret connection string postgres://u:p@h/db"); } }));
    const outcome = await handleWorkflowRpc(harness.deps, who(), call("get_job_status", { job_id: JOB_ID }));
    expect(JSON.stringify(outcome)).not.toContain("postgres://");
    expect(structured(outcome)).toMatchObject({ state: "unavailable", code: "WORKFLOW_INTERNAL_ERROR", retryable: true });
  });
  it("does not print the approval receipt id back in any envelope", async () => {
    const harness = await planned();
    const receipt = await approved(harness);
    const text = JSON.stringify(await handleWorkflowRpc(harness.deps, who(), call("request_compile", compileArgs(harness, receipt))));
    expect(text).not.toContain(receipt);
  });
});
