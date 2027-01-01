import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as mcp } from "../app/api/mcp/route";
import { REMOTE_MCP_MOST_TOOLS } from "./docs-content";
import { MCP_LIVE_EXTENSION_TOOL_COUNT, MCP_LIVE_EXTENSION_TOOLS, MCP_TOOL_NAMES } from "./mcp-tools";
import {
  REMOTE_MCP_CANONICAL_TOOL_SCOPES, REMOTE_MCP_SERVER_VERSION,
  REMOTE_MCP_STAGE2_TOOL_SCOPES,
  REMOTE_MCP_STAGE3_TOOL_SCOPES,
} from "./remote-mcp";
import { DISCOVER_TOOL_DEFINITION } from "./remote-mcp-discover";
import { PROPOSE_TOOL_DEFINITION } from "./remote-mcp-propose";
import { REVIEW_TOOL_DEFINITION } from "./remote-mcp-review";
import { staticUiReply, UI_EXTENSION } from "./remote-mcp-ui";
import { V2_TOOL_DEFINITIONS } from "./remote-mcp-v2-tools";

/*
  Launch audit (2026-12-13): /.well-known/mcp/server-card.json answered 404, so directory
  scanners (Smithery) that cannot complete an authenticated scan had no static fallback.
  The card is a static file, so this test is what keeps it honest: its tool list must stay
  the live twenty-nine -- the nine core reads plus the twenty extension reads the deployment
  serves (canonical search/fetch, the five stage-2, seven stage-3, three v2 reads, discover_sources, get_review and propose_worlds) -- all
  read-only, named from the same tables and definitions the endpoint enforces. If a group is switched on or off in production,
  this file and the docs copy change in the same PR.
*/
const card = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../public/.well-known/mcp/server-card.json"), "utf8"),
) as {
  serverInfo: { name: string; version: string };
  transport: { type: string; endpoint: string };
  authentication: { required: boolean; schemes: string[] };
  tools: Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } }>;
  capabilities: unknown;
  resources: unknown[];
  prompts: unknown[];
};

const FLAGGED = [DISCOVER_TOOL_DEFINITION, REVIEW_TOOL_DEFINITION, PROPOSE_TOOL_DEFINITION];

describe("mcp server card", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("describes each tool as tools/list does with every tool flag on", async () => {
    for (const flag of [
      "ENABLED", "CANONICAL_TOOLS", "STAGE2_TOOLS", "STAGE3_TOOLS", "COMPILE_JOB_LIST", "DISCOVER", "REVIEW_STATUS", "PROPOSE", "OUTPUT_SCHEMAS",
    ]) vi.stubEnv(`TAVONEL_REMOTE_MCP_${flag}`, "true");
    vi.stubEnv("TAVONEL_WORLD_ROUTER", "true");
    vi.stubEnv("TAVONEL_CROSS_WORLD_ASK", "true");
    const response = await mcp(new Request("https://tavonel.com/api/mcp", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }));
    const served = (await response.json()) as { result: { tools: unknown[] } };
    expect(card.tools).toEqual(served.result.tools);
  });

  it("names the canonical server and the live remote endpoint", () => {
    expect(card.serverInfo.name).toBe("com.tavonel/tavonel");
    expect(card.serverInfo.version).toBe("0.1.6");
    expect(REMOTE_MCP_SERVER_VERSION).toBe(card.serverInfo.version);
    expect(card.transport).toEqual({ type: "streamable-http", endpoint: "https://tavonel.com/api/mcp" });
    expect(card.authentication.required).toBe(true);
    expect(card.authentication.schemes).toContain("oauth");
  });

  it("lists exactly the twenty-nine live read-only tools, from the enforced tables", () => {
    const live = [
      ...MCP_TOOL_NAMES,
      ...Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES),
      ...Object.keys(REMOTE_MCP_STAGE2_TOOL_SCOPES),
      ...Object.keys(REMOTE_MCP_STAGE3_TOOL_SCOPES),
      ...Object.values(V2_TOOL_DEFINITIONS).map((tool) => tool.name),
      ...FLAGGED.map((tool) => tool.name),
    ];
    expect(live).toHaveLength(29);
    expect(MCP_LIVE_EXTENSION_TOOL_COUNT).toBe(
      Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES).length +
        Object.keys(REMOTE_MCP_STAGE2_TOOL_SCOPES).length +
        Object.keys(REMOTE_MCP_STAGE3_TOOL_SCOPES).length +
        Object.keys(V2_TOOL_DEFINITIONS).length +
        FLAGGED.length,
    );
    expect(REMOTE_MCP_MOST_TOOLS).toBe(live.length);
    expect(card.tools.map((tool) => tool.name)).toEqual(live);
    // /connect prints these names, so they are held to the card in the same order.
    expect(MCP_LIVE_EXTENSION_TOOLS.map(([name]) => name)).toEqual(live.slice(MCP_TOOL_NAMES.length));
    for (const tool of card.tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema, tool.name).toBeTruthy();
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
    expect(card.prompts).toEqual([]);
  });

  it("declares the static ui://tavonel views and the capabilities initialize answers with", () => {
    const listed = staticUiReply({ id: 1, method: "resources/list" }, { resourcesOn: false }) as { result: { resources: unknown[] } };
    expect(card.resources).toEqual(listed.result.resources);
    expect(card.resources).toHaveLength(3);
    expect(card.capabilities).toEqual({ tools: { listChanged: false }, resources: {}, extensions: UI_EXTENSION });
  });

  it("holds no token, workspace or collection id", () => {
    expect(JSON.stringify(card)).not.toMatch(/tvnl_[a-z]+_[A-Za-z0-9]|eyJ[A-Za-z0-9_-]{10}|collection-[a-f0-9]{32}|pilot-[A-Za-z0-9]|@/);
  });
});
