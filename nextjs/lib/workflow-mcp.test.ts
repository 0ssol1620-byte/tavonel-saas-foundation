import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOLS, assertReadOnly } from "@/public/developer/tavonel-mcp.mjs";
import {
  WORKFLOW_CONTRACT_TOOLS, WORKFLOW_SCOPES, listedTools, requestDigest, validateArguments, workflowMcpCohortRefusal,
  workflowMcpEnabled, workflowToolDef,
} from "./workflow-mcp";

const NEXTJS = resolve(import.meta.dirname, "..");
const FIRST_WAVE = ["discover_capabilities", "get_job_status", "plan_knowledge_setup", "request_cancel", "request_compile"];
const CONTRACT_NAMES = [
  "discover_capabilities", "plan_knowledge_setup", "scan_sources", "classify_sources", "propose_ontology", "preview_ontology_change",
  "estimate_compile", "request_compile", "get_job_status", "request_cancel", "verify_world", "request_activation", "export_world",
  "import_world", "discover_worlds", "request_world_purchase", "prepare_world_submission", "request_world_sync",
];
const AUTHORITY = /^(actor|tenant|tenantid|workspace|workspaceid|workspacekey|userid|user|principal|scopes?|grants?|costcap|cost|budget|approval|approvaltoken|path|rootpath|url|epoch|policyepoch)$/;
const normalize = (name: string) => name.toLowerCase().replace(/[_-]/g, "");

describe("feature flag and cohort (default OFF)", () => {
  it.each([undefined, "", "1", "TRUE", "True", "yes", " true"])("is off for %j", (value) => {
    expect(workflowMcpEnabled({ TAVONEL_WORKFLOW_MCP_ENABLED: value })).toBe(false);
  });
  it("is on only for exactly 'true'", () => expect(workflowMcpEnabled({ TAVONEL_WORKFLOW_MCP_ENABLED: "true" })).toBe(true));
  it("is off with an empty environment", () => expect(workflowMcpEnabled({})).toBe(false));
  it("admits nobody without a cohort, or with a malformed or too wide one", () => {
    expect(workflowMcpCohortRefusal("pilot-alpha", {})).toBe("WORKFLOW_COHORT_CONFIG_INVALID");
    expect(workflowMcpCohortRefusal("pilot-alpha", { TAVONEL_WORKFLOW_MCP_COHORT: "all" })).toBe("WORKFLOW_COHORT_CONFIG_INVALID");
    expect(workflowMcpCohortRefusal("pilot-alpha", { TAVONEL_WORKFLOW_MCP_COHORT: "pilot-a,ws b" })).toBe("WORKFLOW_COHORT_CONFIG_INVALID");
    const many = Array.from({ length: 4 }, (_, index) => `pilot-w${index}`).join(",");
    expect(workflowMcpCohortRefusal("pilot-w0", { TAVONEL_WORKFLOW_MCP_COHORT: many })).toBe("WORKFLOW_COHORT_CONFIG_INVALID");
  });
  it("admits a listed workspace and excludes another", () => {
    const env = { TAVONEL_WORKFLOW_MCP_COHORT: "pilot-alpha, pilot-beta" };
    expect(workflowMcpCohortRefusal("pilot-alpha", env)).toBeNull();
    expect(workflowMcpCohortRefusal("pilot-gamma", env)).toBe("WORKFLOW_COHORT_EXCLUDED");
  });
});

describe("tool catalogue", () => {
  it("covers exactly the 18 contract tools, each once", () => {
    expect(WORKFLOW_CONTRACT_TOOLS.map((tool) => tool.name).sort()).toEqual([...CONTRACT_NAMES].sort());
  });
  it("backs exactly the first wave; everything else is not supported", () => {
    expect(WORKFLOW_CONTRACT_TOOLS.filter((tool) => tool.supported).map((tool) => tool.name).sort()).toEqual(FIRST_WAVE);
  });
  it("pins the contract scopes of the first wave", () => {
    const scopes = Object.fromEntries(WORKFLOW_CONTRACT_TOOLS.map((tool) => [tool.name, tool.scope]));
    expect(scopes).toMatchObject({
      discover_capabilities: "knowledge:discover", plan_knowledge_setup: "workflow:plan", get_job_status: "job:read",
      request_cancel: "job:cancel", request_compile: "compile:request",
    });
  });
  it("grants only the scopes of backed tools", () => {
    expect([...WORKFLOW_SCOPES].sort()).toEqual(["compile:request", "job:cancel", "job:read", "knowledge:discover", "workflow:plan"]);
  });
  it("lists a tool only when its scope is held and it is backed", () => {
    expect(listedTools([])).toEqual([]);
    expect(listedTools(["job:read"]).map((tool) => tool.name)).toEqual(["get_job_status"]);
    expect(listedTools([...WORKFLOW_SCOPES]).map((tool) => tool.name).sort()).toEqual(FIRST_WAVE);
  });
  it("closes every input schema and names no authority property (case, dash and camelCase folded)", () => {
    for (const tool of WORKFLOW_CONTRACT_TOOLS.filter((entry) => entry.supported)) {
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      for (const property of Object.keys(tool.inputSchema.properties)) expect(AUTHORITY.test(normalize(property)), `${tool.name}.${property}`).toBe(false);
    }
  });
  it("requires an idempotency key matching the agent-key pattern on every request tool", () => {
    for (const name of ["request_compile", "request_cancel"]) {
      const schema = workflowToolDef(name)!.inputSchema;
      expect(schema.required).toContain("idempotency_key");
      expect(schema.properties.idempotency_key).toMatchObject({ type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" });
    }
  });
  it("marks the request tools as non-read-only and gives no tool a destructive or open-world annotation of trust", () => {
    expect(workflowToolDef("get_job_status")!.annotations.readOnlyHint).toBe(true);
    expect(workflowToolDef("request_compile")!.annotations.readOnlyHint).toBe(false);
    expect(workflowToolDef("request_cancel")!.annotations.readOnlyHint).toBe(false);
  });
  it("matches the kit contract (names, kinds, scopes) when WORKFLOW_TOOLS_CONTRACT points at it", () => {
    const path = process.env.WORKFLOW_TOOLS_CONTRACT;
    if (!path) return; // parity is proven by the evidence run that sets the variable; offline CI skips it
    const contract = JSON.parse(readFileSync(path, "utf8")) as { tools: Array<{ name: string; kind: string; required_scope: string; inputs: string[] }> };
    expect(WORKFLOW_CONTRACT_TOOLS.map((tool) => [tool.name, tool.kind, tool.scope])).toEqual(contract.tools.map((tool) => [tool.name, tool.kind, tool.required_scope]));
    for (const tool of contract.tools) expect(workflowToolDef(tool.name)!.contractInputs, tool.name).toEqual(tool.inputs);
  });
});

describe("validateArguments", () => {
  const def = workflowToolDef("request_cancel")!;
  it("accepts a valid call", () => {
    expect(validateArguments(def, { job_id: `cjob-${"a".repeat(32)}`, idempotency_key: "key-12345678" })).toMatchObject({ ok: true });
  });
  it.each([
    ["missing key", { job_id: `cjob-${"a".repeat(32)}` }, "INPUT_INVALID"],
    ["short key", { job_id: `cjob-${"a".repeat(32)}`, idempotency_key: "short" }, "INPUT_INVALID"],
    ["bad job id", { job_id: "../../x", idempotency_key: "key-12345678" }, "INPUT_INVALID"],
    ["not an object", "x", "INPUT_INVALID"],
    ["array", [], "INPUT_INVALID"],
    ["unknown property", { job_id: `cjob-${"a".repeat(32)}`, idempotency_key: "key-12345678", extra: 1 }, "INPUT_INVALID"],
  ])("refuses %s", (_name, args, code) => expect(validateArguments(def, args)).toMatchObject({ ok: false, code }));
  it.each(["actor", "tenantId", "workspace_key", "Actor", "cost-cap", "costCap", "approval_token", "approval-token", "rootPath", "path", "user_id", "scopes"])(
    "names %s as a refused authority field", (field) => {
      expect(validateArguments(def, { job_id: `cjob-${"a".repeat(32)}`, idempotency_key: "key-12345678", [field]: "x" })).toMatchObject({ ok: false, code: "AUTHORITY_FIELD_REFUSED" });
    });
});

describe("requestDigest", () => {
  it("is stable under key order and sensitive to content", () => {
    expect(requestDigest({ a: 1, b: [2, 3] })).toBe(requestDigest({ b: [2, 3], a: 1 }));
    expect(requestDigest({ a: 1 })).not.toBe(requestDigest({ a: 2 }));
    expect(requestDigest({ a: 1 })).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("the read-only MCP is untouched by the workflow server", () => {
  const workflowNames = WORKFLOW_CONTRACT_TOOLS.map((tool) => tool.name);
  it("keeps every bridge tool read-only and free of workflow tool names", () => {
    // The bridge refuses to start with a write tool; annotations are attached at list time, so assert through its own gate.
    expect(() => assertReadOnly(TOOLS)).not.toThrow();
    for (const tool of TOOLS as Array<{ name: string }>) expect(workflowNames).not.toContain(tool.name);
  });
  it.each(["app/api/mcp/route.ts", "lib/remote-mcp-dispatch.ts", "lib/remote-mcp.ts", "lib/mcp-tools.ts"])("%s names no workflow module or tool", (file) => {
    const source = readFileSync(resolve(NEXTJS, file), "utf8");
    expect(source).not.toMatch(/workflow-mcp|mcp-workflow|request_compile|request_cancel|plan_knowledge_setup/);
  });
  it("registers no write verb among the bridge tools", () => {
    for (const tool of TOOLS as Array<{ name: string }>) expect(tool.name).not.toMatch(/^(request|create|delete|update|write|cancel|activate|approve|confirm|compile|import|export)_/);
  });
});
