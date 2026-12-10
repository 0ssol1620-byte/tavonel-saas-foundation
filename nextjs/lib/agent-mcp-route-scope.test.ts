import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authorize, callTool } = vi.hoisted(() => ({ authorize: vi.fn(), callTool: vi.fn() }));

vi.mock("@/lib/developer-auth", () => ({ authorizeAgentRequest: authorize }));
vi.mock("@/lib/agent-mcp-tools", async (importOriginal) => ({ ...(await importOriginal() as Record<string, unknown>), callAgentTool: callTool }));

import { POST } from "@/app/api/agent-mcp/route";

/* A tool behind its own flag is resolved after authorization, so its scope is checked against the credential's own scopes then. */

const WORKSPACE = "pilot-969dc192daa24119";
const principal = (scopes: string[]) => ({
  kind: "agent", workspaceKey: WORKSPACE, userId: "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a", keyId: "key-1", grantId: "grant-1",
  scopes, authorizationRevision: 2, workspaceRole: "owner",
});
const call = (name: string, args: unknown = {}) => POST(new Request("https://tavonel.test/api/agent-mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer x" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
}));

beforeEach(() => {
  process.env.TAVONEL_AGENT_PROPOSALS_ENABLED = "true";
  process.env.TAVONEL_AGENT_PROPOSALS_COHORT = WORKSPACE;
  process.env.TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED = "true";
  callTool.mockResolvedValue({ ok: true, output: {} });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const key of ["TAVONEL_AGENT_PROPOSALS_ENABLED", "TAVONEL_AGENT_PROPOSALS_COHORT", "TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED"]) delete process.env[key];
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("POST /api/agent-mcp tool scope", () => {
  it("refuses a flag-gated agent:propose tool for an agent:read credential, 403 API_SCOPE_REQUIRED, and runs nothing", async () => {
    authorize.mockResolvedValue({ ok: true, principal: principal(["agent:read"]) });
    for (const name of ["preflight_compile", "request_compile", "ask_ontology_question"]) {
      const response = await call(name);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: -32001, message: "API_SCOPE_REQUIRED" } });
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it("runs the same tool for a credential that holds agent:propose, and a read tool for agent:read", async () => {
    authorize.mockResolvedValue({ ok: true, principal: principal(["agent:read", "agent:propose"]) });
    expect((await call("preflight_compile")).status).toBe(200);
    authorize.mockResolvedValue({ ok: true, principal: principal(["agent:read"]) });
    expect((await call("list_ontology_questions")).status).toBe(200);
    expect(callTool).toHaveBeenCalledTimes(2);
  });
});
