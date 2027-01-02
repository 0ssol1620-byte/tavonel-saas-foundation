import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOLS as STDIO_TOOLS } from "../public/developer/tavonel-mcp.mjs";
import { READ_ONLY_TOOLS } from "../scripts/mcp-host-harness.mjs";
import { MCP_TOOL_NAMES } from "./mcp-tools";
import { DISCOVER_TOOL_DEFINITION } from "./remote-mcp-discover";
import { CANONICAL_TOOL_DEFINITIONS, createWorldReadFacade } from "./remote-mcp-facade";
import { PROPOSE_TOOL_DEFINITION } from "./remote-mcp-propose";
import { REVIEW_TOOL_DEFINITION } from "./remote-mcp-review";
import { STAGE2_TOOL_DEFINITIONS } from "./remote-mcp-stages";
import { SNAPSHOT_ID_PROPERTY, STAGE3_TOOL_DEFINITIONS } from "./remote-mcp-stage3";
import { V2_TOOL_DEFINITIONS } from "./remote-mcp-v2-tools";
import {
  REMOTE_MCP_CANONICAL_TOOL_SCOPES,
  REMOTE_MCP_PROTOCOL_VERSIONS,
  REMOTE_MCP_STAGE2_TOOL_SCOPES,
  REMOTE_MCP_STAGE3_TOOL_SCOPES,
} from "./remote-mcp";

/*
  O-11 MCP docs/manifest alignment (2026-12-18, local, no network).

  Four artifacts describe the same MCP server and each has its own test: server.json (the registry
  entry, lib/mcp-registry-auth.test.ts), the static server card (lib/mcp-server-card.test.ts),
  /docs/mcp (lib/docs-content.test.ts) and the host E2E harness (lib/mcp-host-harness.test.ts). None
  of them compared one artifact to another, so a card edit that drifted from server.json, or a
  harness allow-list that lagged the live tool list, passed every suite. This file pins only those
  cross-artifact relations; it restates nothing the single-artifact suites already pin.
*/
const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const json = <T = Record<string, any>>(path: string) => JSON.parse(read(path)) as T; // eslint-disable-line @typescript-eslint/no-explicit-any -- manifests are read by path

type Tool = { name: string; title?: string; description?: string; inputSchema?: any; outputSchema?: any; annotations?: Record<string, unknown> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON Schema is opaque here
type Icon = { src: string; mimeType?: string; sizes?: string[] };

const server = json("server.json");
const card = json<{
  $schema: string;
  serverInfo: { name: string; title: string; version: string; description: string; websiteUrl: string; icons: Icon[] };
  protocolVersion: string;
  transport: { type: string; endpoint: string };
  capabilities: { tools: { listChanged: boolean } };
  authentication: { required: boolean; schemes: string[] };
  tools: Tool[];
}>("nextjs/public/.well-known/mcp/server-card.json");
const liveNames = [
  ...MCP_TOOL_NAMES,
  ...Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES),
  ...Object.keys(REMOTE_MCP_STAGE2_TOOL_SCOPES),
  ...Object.keys(REMOTE_MCP_STAGE3_TOOL_SCOPES),
  ...Object.values(V2_TOOL_DEFINITIONS).map((tool) => tool.name),
  DISCOVER_TOOL_DEFINITION.name,
  REVIEW_TOOL_DEFINITION.name,
  PROPOSE_TOOL_DEFINITION.name,
];

describe("server.json and the server card describe one server", () => {
  it("agree on name, title, version, website and the remote endpoint", () => {
    expect(card.serverInfo.name).toBe(server.name);
    expect(card.serverInfo.title).toBe(server.title);
    expect(card.serverInfo.version).toBe(server.version);
    expect(card.serverInfo.websiteUrl).toBe(server.websiteUrl);
    expect(server.remotes).toHaveLength(1);
    expect(card.transport).toEqual({ type: server.remotes[0].type, endpoint: server.remotes[0].url });
  });

  it("opens the card description with the registry description, so the two never tell different stories", () => {
    expect(card.serverInfo.description.startsWith(server.description)).toBe(true);
  });

  it("only lists icons the registry entry also lists, with the same type and size", () => {
    const registry = new Map((server.icons as Icon[]).map((icon) => [icon.src, icon]));
    expect(card.serverInfo.icons.length).toBeGreaterThan(0);
    for (const icon of card.serverInfo.icons) expect(registry.get(icon.src), icon.src).toEqual(icon);
  });

  it("names the protocol revision the endpoint speaks first, and its card word count matches the tool list", () => {
    expect(card.protocolVersion).toBe(REMOTE_MCP_PROTOCOL_VERSIONS[0]);
    expect(card.capabilities.tools.listChanged).toBe(false);
    const words = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
    const sayCount = (n: number) => (n <= 20 ? words[n] : `twenty-${words[n - 20]}`);
    expect(card.serverInfo.description).toContain(`serves ${sayCount(card.tools.length)} read-only tools live`);
    expect(card.serverInfo.description).toContain(`${sayCount(MCP_TOOL_NAMES.length)} core reads plus ${sayCount(card.tools.length - MCP_TOOL_NAMES.length)} extension reads`);
  });
});

describe("the server card's tools are well formed and match the shipped stdio server", () => {
  it("has unique names, object input schemas that refuse unknown keys, and no write or activation tool", () => {
    const names = card.tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of card.tools) {
      expect(tool.name, tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(tool.inputSchema?.type, tool.name).toBe("object");
      expect(tool.inputSchema?.additionalProperties, tool.name).toBe(false);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
      expect(tool.annotations?.openWorldHint, tool.name).toBe(false);
      expect(tool.name, tool.name).not.toMatch(/^(create|update|delete|write|upload|activate|promote|rollback|set|revoke)_/);
    }
  });

  it("keeps every required input and output property declared in its own schema", () => {
    for (const tool of card.tools) {
      for (const [label, schema] of [["inputSchema", tool.inputSchema], ["outputSchema", tool.outputSchema]] as const) {
        if (!schema) continue;
        const declared = Object.keys(schema.properties ?? {});
        for (const key of schema.required ?? []) expect(declared, `${tool.name}.${label}.${key}`).toContain(key);
      }
    }
  });

  it("describes the nine core tools as the stdio server the channel pins does, plus the remote-only additions", async () => {
    expect(STDIO_TOOLS.map((tool: Tool) => tool.name)).toEqual([...MCP_TOOL_NAMES]);
    // The remote endpoint's world-read layer rewrites get_world and get_evidence in tools/list (lib/remote-mcp-facade.ts).
    const remote = await createWorldReadFacade({ handle: async () => ({ result: { tools: STDIO_TOOLS } }) })({ method: "tools/list" }) as { result: { tools: Tool[] } };
    for (const stdio of remote.result.tools) {
      const published = card.tools.find((tool) => tool.name === stdio.name);
      expect(published, stdio.name).toBeDefined();
      expect(published!.description, stdio.name).toBe(stdio.description);
      // The stage-3 layer of the remote endpoint (lib/remote-mcp-stage3.ts) adds snapshot_id to search_world's
      // input schema in tools/list; the stdio server has no such argument.
      const expected = structuredClone(stdio.inputSchema);
      if (stdio.name === "search_world") expected.properties.snapshot_id = SNAPSHOT_ID_PROPERTY;
      expect(published!.inputSchema, stdio.name).toEqual(expected);
    }
  });

  it("publishes the twenty extension tools exactly as the endpoint's definitions declare them", () => {
    const definitions = [
      ...CANONICAL_TOOL_DEFINITIONS,
      ...STAGE2_TOOL_DEFINITIONS,
      ...STAGE3_TOOL_DEFINITIONS,
      ...Object.values(V2_TOOL_DEFINITIONS),
      DISCOVER_TOOL_DEFINITION,
      REVIEW_TOOL_DEFINITION,
      PROPOSE_TOOL_DEFINITION,
    ];
    expect(definitions.map((tool) => tool.name)).toEqual(liveNames.slice(MCP_TOOL_NAMES.length));
    for (const definition of definitions) {
      const published = card.tools.find((tool) => tool.name === definition.name);
      expect(published, definition.name).toBeDefined();
      expect(published, definition.name).toEqual(definition);
    }
  });

  it("lists the core nine in the same order in the card and in the npm package's smoke test", () => {
    const smoke = read("packages/tavonel-mcp/scripts/smoke.mjs");
    const listed = /const EXPECTED_TOOLS = \[([\s\S]*?)\];/.exec(smoke)![1].match(/'([a-z_]+)'/g)!.map((entry) => entry.replaceAll("'", ""));
    expect(listed).toEqual([...MCP_TOOL_NAMES]);
    expect(card.tools.slice(0, MCP_TOOL_NAMES.length).map((tool) => tool.name)).toEqual(listed);
  });
});

describe("/docs/mcp agrees with the manifests", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  const text = async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.resetModules();
    const { findDocsSection } = await import("./docs-content");
    return JSON.stringify(findDocsSection("mcp")!.blocks);
  };

  it("names the remote URL, the protocol revision and the registry name the manifests carry", async () => {
    const body = await text();
    expect(body).toContain(card.transport.endpoint);
    expect(body).toContain(`protocol revision ${card.protocolVersion}`);
    expect(body).toContain(server.name);
    // The published npm version.
    expect(body).toContain(`${server.packages[0].identifier}\` (0.1.6`);
  });

  it("documents both authentication schemes the card declares: OAuth and a bearer API key", async () => {
    const body = await text();
    expect(card.authentication.schemes).toEqual(["oauth", "bearer"]);
    expect(body).toContain("Authorization code with PKCE S256");
    expect(body).toContain("Bearer ${TAVONEL_API_KEY}");
  });
});

describe("the host E2E harness's read-only allow-list does not drift from the card", () => {
  it("allows only tools the card publishes as read-only, and each one is live", () => {
    const published = new Map(card.tools.map((tool) => [tool.name, tool]));
    for (const name of READ_ONLY_TOOLS as readonly string[]) {
      expect(published.get(name), name).toBeDefined();
      expect(published.get(name)!.annotations?.readOnlyHint, name).toBe(true);
      expect(liveNames, name).toContain(name);
    }
  });

  it("covers the nine core tools and search/fetch, the 11 the host smoke runs were scoped to", () => {
    expect(READ_ONLY_TOOLS).toEqual(expect.arrayContaining([...MCP_TOOL_NAMES, ...Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES)]));
    expect(READ_ONLY_TOOLS).toHaveLength(MCP_TOOL_NAMES.length + Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES).length);
  });
});
