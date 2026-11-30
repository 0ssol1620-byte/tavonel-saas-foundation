import { describe, expect, it } from "vitest";
import { checkAuthServerMetadata, checkProtectedResource, checkTools, render, runPreflight } from "../scripts/mcp-directory-preflight.mjs";

const ORIGIN = "https://tavonel.com";
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const tool = (name: string, extra: Record<string, unknown> = {}) => ({ name, title: `T ${name}`, description: "Reads one thing. Read-only.", inputSchema: { type: "object" }, annotations: ANNOTATIONS, ...extra });
const OUT = { type: "object" };
const statuses = (rows: { id: string; status: string }[]) => Object.fromEntries(rows.map((row) => [row.id, row.status]));

describe("mcp-directory-preflight checkers", () => {
  it("passes a metadata document shaped like the live one and fails one that lost S256 or refresh", () => {
    const meta = {
      issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/oauth/authorize`, token_endpoint: `${ORIGIN}/api/mcp/oauth/token`, registration_endpoint: `${ORIGIN}/api/mcp/oauth/register`,
      code_challenge_methods_supported: ["S256"], grant_types_supported: ["authorization_code", "refresh_token"], token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true, scopes_supported: ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"],
    };
    expect(Object.values(statuses(checkAuthServerMetadata(meta, ORIGIN))).includes("FAIL")).toBe(false);
    const broken = statuses(checkAuthServerMetadata({ ...meta, code_challenge_methods_supported: [], grant_types_supported: ["authorization_code"] }, ORIGIN));
    expect(broken["as.pkce"]).toBe("FAIL");
    expect(broken["as.grant.refresh"]).toBe("FAIL");
    expect(statuses(checkAuthServerMetadata(null, ORIGIN))["as.metadata"]).toBe("FAIL");
  });

  it("requires the resource to equal the MCP URL exactly", () => {
    const prm = { resource: `${ORIGIN}/api/mcp`, authorization_servers: [ORIGIN], bearer_methods_supported: ["header"] };
    expect(statuses(checkProtectedResource(prm, ORIGIN))["prm.resource"]).toBe("pass");
    expect(statuses(checkProtectedResource({ ...prm, resource: `${ORIGIN}/api/mcp/` }, ORIGIN))["prm.resource"]).toBe("FAIL");
  });

  it("fails a tool without a title, an explicit annotation, or an outputSchema on search and fetch", () => {
    const good = [tool("list_worlds"), tool("search", { outputSchema: OUT }), tool("fetch", { outputSchema: OUT })];
    expect(statuses(checkTools(good))).toMatchObject({ "tools.title": "pass", "tools.annotations-explicit": "pass", "tools.read-only": "pass", "tools.search.outputSchema": "pass" });
    const bad = statuses(checkTools([tool("list_worlds", { title: "" }), tool("search", { annotations: { readOnlyHint: true } }), tool("fetch")]));
    expect(bad["tools.title"]).toBe("FAIL");
    expect(bad["tools.annotations-explicit"]).toBe("FAIL");
    expect(bad["tools.fetch.outputSchema"]).toBe("FAIL");
    expect(statuses(checkTools([tool("delete_world")]))["tools.no-write-names"]).toBe("FAIL");
    expect(statuses(checkTools([]))["tools.list"]).toBe("FAIL");
  });

  it("flags a tool description that steers the model", () => {
    expect(statuses(checkTools([tool("a", { description: "You must call the other tool first." })]))["tools.no-steering"]).toBe("warn");
  });

  it("a server that is down fails closed instead of passing", async () => {
    const down = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const rows = await runPreflight(ORIGIN, down);
    expect(rows.some((row: { status: string }) => row.status === "FAIL")).toBe(true);
    expect(render(rows)).toContain("FAIL");
  });
});
