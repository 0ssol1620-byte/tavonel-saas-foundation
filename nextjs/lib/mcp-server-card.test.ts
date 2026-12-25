import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_LIVE_EXTENSION_TOOL_COUNT, MCP_LIVE_EXTENSION_TOOLS, MCP_TOOL_NAMES } from "./mcp-tools";
import {
  REMOTE_MCP_CANONICAL_TOOL_SCOPES,
  REMOTE_MCP_STAGE2_TOOL_SCOPES,
  REMOTE_MCP_STAGE3_TOOL_SCOPES,
} from "./remote-mcp";

/*
  Launch audit (2026-12-13): /.well-known/mcp/server-card.json answered 404, so directory
  scanners (Smithery) that cannot complete an authenticated scan had no static fallback.
  The card is a static file, so this test is what keeps it honest: its tool list must stay
  the live twenty-three -- the nine core reads plus the fourteen extension reads the deployment
  serves (canonical search/fetch, the five stage-2 reads and the seven stage-3 reads) -- all
  read-only, named from
  the same tables the endpoint enforces. If a group is switched on or off in production,
  this file and the docs copy change in the same PR.
*/
const card = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../public/.well-known/mcp/server-card.json"), "utf8"),
) as {
  serverInfo: { name: string; version: string };
  transport: { type: string; endpoint: string };
  authentication: { required: boolean; schemes: string[] };
  tools: Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } }>;
  resources: unknown[];
  prompts: unknown[];
};

describe("mcp server card", () => {
  it("names the canonical server and the live remote endpoint", () => {
    expect(card.serverInfo.name).toBe("com.tavonel/tavonel");
    expect(card.serverInfo.version).toBe("0.1.5");
    expect(card.transport).toEqual({ type: "streamable-http", endpoint: "https://tavonel.com/api/mcp" });
    expect(card.authentication.required).toBe(true);
    expect(card.authentication.schemes).toContain("oauth");
  });

  it("lists exactly the twenty-three live read-only tools, from the enforced tables", () => {
    const live = [
      ...MCP_TOOL_NAMES,
      ...Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES),
      ...Object.keys(REMOTE_MCP_STAGE2_TOOL_SCOPES),
      ...Object.keys(REMOTE_MCP_STAGE3_TOOL_SCOPES),
    ];
    expect(live).toHaveLength(23);
    expect(MCP_LIVE_EXTENSION_TOOL_COUNT).toBe(
      Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES).length +
        Object.keys(REMOTE_MCP_STAGE2_TOOL_SCOPES).length +
        Object.keys(REMOTE_MCP_STAGE3_TOOL_SCOPES).length,
    );
    expect(card.tools.map((tool) => tool.name)).toEqual(live);
    // /connect prints these names, so they are held to the card in the same order.
    expect(MCP_LIVE_EXTENSION_TOOLS.map(([name]) => name)).toEqual(live.slice(MCP_TOOL_NAMES.length));
    for (const tool of card.tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema, tool.name).toBeTruthy();
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
    expect(card.resources).toEqual([]);
    expect(card.prompts).toEqual([]);
  });
});
