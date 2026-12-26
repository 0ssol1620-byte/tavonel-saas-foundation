import { describe, expect, it, vi } from "vitest";
import { GENERIC_MIXED_CORPUS_BLUEPRINT } from "./collection-compiler";
import { RELATION_ENDPOINTS } from "./collection-patch";
import {
  WORKFLOW_ONTOLOGY_TOOLS, WORKFLOW_SCOPES, WORKFLOW_WRITE_SCOPES, isWorkflowScope, listedTools, validateArguments, workflowOntologyEnabled,
  workflowScopesFor, workflowToolDef, type WorkflowPrincipal,
} from "./workflow-mcp";
import { BUILT_IN_WORLD_SCHEMA, evaluateSchemaChanges, schemaDigest, type SchemaChange } from "./workflow-mcp-ontology";
import { createMemoryOntologyDraftPort, createSqlOntologyDraftPort, type OntologyDraftPort } from "./workflow-mcp-ontology-store";
import { ONTOLOGY_DRAFTS_PER_DAY } from "./workflow-mcp-ontology-tools";
import { rateClassOf, EFFECT_TOOLS } from "./workflow-mcp-ratelimit";
import { OTHER_USER, call, makeDeps, principal, structured } from "./workflow-mcp-testkit";
import { handleWorkflowRpc, type WorkflowMcpDeps } from "./workflow-mcp-tools";

const NAMES = ["get_ontology_schema", "validate_ontology_draft", "propose_ontology_change", "get_ontology_draft"];
const who = (over: Partial<WorkflowPrincipal> = {}) => principal({ scopes: [...WORKFLOW_SCOPES, "ontology:read", "ontology:propose"], ...over });
const ADD: SchemaChange[] = [{ op: "add_class", name: "Contract" }, { op: "add_relation", name: "governs", from: "contract", to: "Entity" }];
const proposal = (over: Record<string, unknown> = {}) => ({
  summary: "Track contracts apart from other documents.", base_schema_digest: schemaDigest(BUILT_IN_WORLD_SCHEMA), changes: ADD, idempotency_key: "idem-onto-0001", ...over,
});

function harness(drafts: OntologyDraftPort = createMemoryOntologyDraftPort()) {
  const { deps } = makeDeps({ ontology: drafts });
  const run = async (name: string, args: unknown, as: WorkflowPrincipal = who(), over: WorkflowMcpDeps = deps) =>
    structured(await handleWorkflowRpc(over, as, call(name, args)));
  return { deps, drafts, run };
}

describe("built-in vocabulary", () => {
  it("is the compiler's: blueprint classes and every predicate with its ends", () => {
    expect(BUILT_IN_WORLD_SCHEMA.classes).toEqual([...GENERIC_MIXED_CORPUS_BLUEPRINT.ontologyClasses]);
    expect(Object.fromEntries(BUILT_IN_WORLD_SCHEMA.relations.map((r) => [r.name, [r.from, r.to]]))).toEqual(RELATION_ENDPOINTS);
  });
});

describe("evaluateSchemaChanges", () => {
  const codes = (changes: SchemaChange[]) => evaluateSchemaChanges(changes).problems.map((problem) => problem.code);

  it("applies in order, resolves names by any letter case and leaves the base alone", () => {
    const before = schemaDigest(BUILT_IN_WORLD_SCHEMA);
    const result = evaluateSchemaChanges(ADD);
    expect(result).toMatchObject({ valid: true, review: ["Add a new kind of thing: Contract.", "Add a link: Contract governs Entity."] });
    expect(result.schema.relations.at(-1)).toEqual({ name: "governs", from: "Contract", to: "Entity" });
    expect(schemaDigest(BUILT_IN_WORLD_SCHEMA)).toBe(before);
  });
  it("carries a rename into the links that use the kind", () => {
    const result = evaluateSchemaChanges([{ op: "rename_class", name: "Topic", new_name: "Subject" }]);
    expect(result.schema.relations.find((r) => r.name === "discusses_topic")?.to).toBe("Subject");
  });
  it("accepts names in the person's own language", () => {
    expect(evaluateSchemaChanges([{ op: "add_class", name: "계약서" }]).valid).toBe(true);
  });
  it.each<[string, SchemaChange, string]>([
    ["a duplicate", { op: "add_class", name: "entity" }, "NAME_TAKEN"],
    ["an unknown kind", { op: "remove_class", name: "Nope" }, "NOT_FOUND"],
    ["removing evidence", { op: "remove_class", name: "Evidence" }, "PROTECTED"],
    ["renaming claims", { op: "rename_class", name: "Claim", new_name: "Fact" }, "PROTECTED"],
    ["removing the evidence link", { op: "remove_relation", name: "supported_by" }, "PROTECTED"],
    ["removing a kind still linked", { op: "remove_class", name: "Topic" }, "STILL_USED"],
    ["a link to nothing", { op: "add_relation", name: "x", from: "Entity", to: "Ghost" }, "END_NOT_FOUND"],
    ["a missing field", { op: "add_relation", name: "x", from: "Entity" }, "FIELD_MISSING"],
    ["a field the op ignores", { op: "add_class", name: "X", to: "Entity" }, "FIELD_NOT_USED"],
    ["no change", { op: "rename_class", name: "Topic", new_name: "Topic" }, "NO_CHANGE"],
    ["markup in a name", { op: "add_class", name: "<script>" }, "NAME_INVALID"],
    ["a control character in the reason", { op: "add_class", name: "X", why: "a\u0000b" }, "TEXT_INVALID"],
  ])("refuses %s", (_name, change, code) => expect(codes([change])).toEqual([code]));
  it("reports every problem with its position and is not valid", () => {
    const result = evaluateSchemaChanges([{ op: "add_class", name: "Contract" }, { op: "remove_class", name: "Claim" }]);
    expect(result).toMatchObject({ valid: false, problems: [{ change: 1, code: "PROTECTED" }] });
  });
});

describe("flag, scopes and tool list", () => {
  it("is off unless exactly 'true', and offers no scope while off", () => {
    for (const value of [undefined, "", "1", "TRUE", " true"]) expect(workflowOntologyEnabled({ TAVONEL_WORKFLOW_MCP_ONTOLOGY_ENABLED: value })).toBe(false);
    expect(workflowScopesFor({})).toEqual(WORKFLOW_SCOPES);
    expect(workflowScopesFor({ TAVONEL_WORKFLOW_MCP_ONTOLOGY_ENABLED: "true" })).toContain("ontology:propose");
    expect(isWorkflowScope("ontology:read")).toBe(true);
    expect(WORKFLOW_WRITE_SCOPES).toContain("ontology:propose");
  });
  it("lists only with a wired store and the scope; saving needs its own scope", () => {
    expect(listedTools(["ontology:read", "ontology:propose"])).toEqual([]);
    expect(listedTools(["ontology:read"], { ontology: true }).map((t) => t.name)).toEqual(["get_ontology_schema", "validate_ontology_draft", "get_ontology_draft"]);
    expect(listedTools(["ontology:read", "ontology:propose"], { ontology: true }).map((t) => t.name)).toEqual(NAMES);
  });
  it("has no tool that approves, applies or activates", () => {
    expect(WORKFLOW_ONTOLOGY_TOOLS.map((t) => t.name)).toEqual(NAMES);
    for (const name of NAMES) expect(name).not.toMatch(/approve|apply|activate|publish|delete/);
  });
  it("counts a save as an effect: strict rate class and audit-before-write", () => {
    expect(EFFECT_TOOLS.has("propose_ontology_change")).toBe(true);
    expect(rateClassOf("propose_ontology_change")).toBe("request");
  });
  it("closes the nested change objects", () => {
    const def = workflowToolDef("validate_ontology_draft")!;
    expect(validateArguments(def, { changes: ADD }).ok).toBe(true);
    for (const changes of [[], [{ op: "activate", name: "X" }], [{ op: "add_class", name: "X", approval: "yes" }], [{ name: "X" }], ["add_class"], Array(21).fill(ADD[0])]) {
      expect(validateArguments(def, { changes })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    }
  });
});

describe("tools", () => {
  it("answers not_supported while the store is not wired, and discover stays as before", async () => {
    const { run } = harness();
    const off = makeDeps().deps;
    expect(await run("get_ontology_schema", {}, who(), off)).toMatchObject({ state: "not_supported" });
    expect(await run("propose_ontology_change", proposal(), who(), off)).toMatchObject({ state: "not_supported" });
    const operations = (await run("discover_capabilities", {}, who(), off)).data.operations.map((o: { name: string }) => o.name);
    expect(operations).not.toContain("get_ontology_schema");
    expect((await run("discover_capabilities", {})).data.operations.map((o: { name: string }) => o.name)).toEqual(expect.arrayContaining(NAMES));
  });
  it("refuses a save without the propose scope and writes nothing", async () => {
    const drafts = createMemoryOntologyDraftPort();
    const { deps } = harness(drafts);
    const outcome = await handleWorkflowRpc(deps, who({ scopes: ["ontology:read"] }), call("propose_ontology_change", proposal()));
    expect(outcome).toMatchObject({ status: 403, scopeNeeded: "ontology:propose" });
    expect(drafts.rows).toHaveLength(0);
  });
  it("validates without saving", async () => {
    const drafts = createMemoryOntologyDraftPort();
    const { run } = harness(drafts);
    expect(await run("validate_ontology_draft", { changes: ADD })).toMatchObject({ state: "ok", code: "ONTOLOGY_DRAFT_VALID", data: { saved: false } });
    expect(await run("validate_ontology_draft", { changes: [{ op: "remove_class", name: "Claim" }] })).toMatchObject({ state: "ok", code: "ONTOLOGY_DRAFT_INVALID", data: { valid: false } });
    expect(drafts.rows).toHaveLength(0);
  });
  it("saves a draft that is waiting for a person, reads it back and lists it", async () => {
    const drafts = createMemoryOntologyDraftPort();
    const { run } = harness(drafts);
    const saved = await run("propose_ontology_change", proposal());
    expect(saved).toMatchObject({ state: "draft", code: "ONTOLOGY_DRAFT_SAVED", data: { review_status: "awaiting_human_review", live: false, replayed: false } });
    expect(drafts.rows[0]).toMatchObject({ workspaceKey: who().workspaceKey, userId: who().userId });
    const draftId = saved.data.draft_id as string;
    expect(await run("get_ontology_draft", { draft_id: draftId })).toMatchObject({ state: "ok", data: { review_status: "awaiting_human_review", live: false, base_is_current: true, change_count: 2 } });
    expect((await run("get_ontology_draft", {})).data.drafts).toMatchObject([{ draft_id: draftId }]);
    // The schema tool still answers the built-in vocabulary: a saved draft changed nothing.
    expect((await run("get_ontology_schema", {})).data.schema).toEqual(BUILT_IN_WORLD_SCHEMA);
  });
  it("saves nothing for an invalid or stale change set", async () => {
    const drafts = createMemoryOntologyDraftPort();
    const { run } = harness(drafts);
    expect(await run("propose_ontology_change", proposal({ changes: [{ op: "remove_class", name: "Evidence" }] }))).toMatchObject({ state: "refused", code: "ONTOLOGY_DRAFT_INVALID" });
    expect(await run("propose_ontology_change", proposal({ base_schema_digest: `sha256:${"0".repeat(64)}` }))).toMatchObject({ state: "conflict", code: "ONTOLOGY_SCHEMA_CHANGED" });
    expect(await run("propose_ontology_change", proposal({ workspace_key: "pilot-other" }))).toMatchObject({ state: "refused", code: "AUTHORITY_FIELD_REFUSED" });
    expect(drafts.rows).toHaveLength(0);
  });
  it("replays the same key and request, and refuses the key with another request", async () => {
    const drafts = createMemoryOntologyDraftPort();
    const { run } = harness(drafts);
    const first = await run("propose_ontology_change", proposal());
    expect((await run("propose_ontology_change", proposal())).data).toMatchObject({ draft_id: first.data.draft_id, replayed: true });
    expect(await run("propose_ontology_change", proposal({ summary: "Something else." }))).toMatchObject({ state: "conflict", code: "IDEMPOTENCY_KEY_REUSED" });
    expect(drafts.rows).toHaveLength(1);
  });
  it("keeps a draft to the person who saved it, also as the one being replaced", async () => {
    const { run } = harness();
    const draftId = (await run("propose_ontology_change", proposal())).data.draft_id as string;
    for (const other of [who({ userId: OTHER_USER }), who({ workspaceKey: "pilot-beta" })]) {
      expect(await run("get_ontology_draft", { draft_id: draftId }, other)).toMatchObject({ state: "refused", code: "ONTOLOGY_DRAFT_NOT_FOUND" });
      expect((await run("get_ontology_draft", {}, other)).data.drafts).toEqual([]);
      expect(await run("propose_ontology_change", proposal({ replaces_draft_id: draftId }), other)).toMatchObject({ code: "ONTOLOGY_DRAFT_NOT_FOUND" });
    }
  });
  it("stops at the daily cap", async () => {
    const { run } = harness();
    for (let i = 0; i < ONTOLOGY_DRAFTS_PER_DAY; i++) await run("propose_ontology_change", proposal({ idempotency_key: `idem-cap-${1000 + i}` }));
    expect(await run("propose_ontology_change", proposal({ idempotency_key: "idem-cap-over" }))).toMatchObject({ state: "refused", code: "ONTOLOGY_DRAFT_LIMIT" });
    const retried = await run("propose_ontology_change", proposal({ idempotency_key: `idem-cap-${999 + ONTOLOGY_DRAFTS_PER_DAY}` }));
    expect(retried).toMatchObject({ state: "draft", data: { replayed: true } });
  });
  it.each<[string, Response | null, string, boolean]>([
    ["the table is not applied", new Response(JSON.stringify({ code: "PGRST205" }), { status: 404 }), "ONTOLOGY_STORE_NOT_PROVISIONED", false],
    ["the grant is missing", new Response(JSON.stringify({ code: "42501" }), { status: 403 }), "ONTOLOGY_STORE_NOT_PROVISIONED", false],
    ["the key is refused", new Response("{}", { status: 401 }), "ONTOLOGY_STORE_NOT_PROVISIONED", false],
    ["the database fails", new Response("secret-row-text", { status: 500 }), "ONTOLOGY_STORE_UNAVAILABLE", true],
    ["the database cannot be reached", null, "ONTOLOGY_STORE_UNAVAILABLE", true],
  ])("never says saved when %s, and says whether retrying can help", async (_case, response, code, retryable) => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
    const { run } = harness(createSqlOntologyDraftPort(async () => response?.clone() ?? null));
    for (const [name, args] of [["propose_ontology_change", proposal()], ["get_ontology_draft", {}]] as const) {
      const answer = await run(name, args);
      expect(answer).toMatchObject({ state: "unavailable", code, retryable });
      expect(JSON.stringify(answer)).not.toMatch(/PGRST|42501|secret-row-text|v37_/);
    }
    // The operator gets the status and, for a setup fault, what to check; never the database's own text.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(code);
    expect(lines[0]!.includes("20261225010000")).toBe(!retryable);
    expect(lines.join()).not.toContain("secret-row-text");
    log.mockRestore();
  });
  it("tells the agent how to ask", () => {
    const description = workflowToolDef("get_ontology_schema")!.description;
    expect(description).toMatch(/one or two/);
    expect(description).toMatch(/two concrete examples/);
  });
});
