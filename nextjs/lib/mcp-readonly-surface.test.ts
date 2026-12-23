import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as mcp } from "../app/api/mcp/route";
import { REMOTE_MCP_SCOPES, remoteMcpToolScope } from "./remote-mcp";

/*
  The directory-facing connector, pinned at the transport: /api/mcp serves exactly these twenty-three tools, all read-only, with
  no write scope, whatever else is switched on -- the Workflow Control MCP (/api/mcp-workflow) included. A change to this list
  is a change to what a directory reviewed; make it here on purpose.
*/
const TOOLS_23 = [
  "list_sources", "list_worlds", "get_world", "search_world", "ask_world", "get_object", "get_relation", "get_evidence", "download_package",
  "search", "fetch",
  "get_world_context", "get_revision_diff", "compare_vintages", "explore_graph", "query_facts",
  "get_changes", "trace_relationship", "get_source_span", "get_compile_status", "list_recent_changes", "get_knowledge_freshness", "explain_answer",
];
const READ_SCOPES = ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"];

type Listed = { name: string; annotations: Record<string, unknown> };

beforeEach(() => {
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  for (const flag of ["CANONICAL_TOOLS", "STAGE2_TOOLS", "STAGE3_TOOLS", "OUTPUT_SCHEMAS", "TABLE_LAYOUT", "RESOURCES", "WORLD_GRANTS"]) {
    vi.stubEnv(`TAVONEL_REMOTE_MCP_${flag}`, "true");
  }
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/mcp is the read-only connector", () => {
  it("lists exactly the twenty-three tools, each readOnlyHint true and not destructive, with every read layer and the Workflow MCP on", async () => {
    const response = await mcp(new Request("https://tavonel.test/api/mcp", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }));
    expect(response.status).toBe(200);
    const { tools } = ((await response.json()) as { result: { tools: Listed[] } }).result;
    expect(tools.map((tool) => tool.name)).toEqual(TOOLS_23);
    for (const tool of tools) expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("asks for read scopes only: no tool and no token scope can write", () => {
    expect([...REMOTE_MCP_SCOPES]).toEqual(READ_SCOPES);
    for (const name of TOOLS_23) expect(READ_SCOPES, name).toContain(remoteMcpToolScope(name, true, true, true));
  });
});
