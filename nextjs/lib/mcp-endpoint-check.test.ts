import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as mcp } from "@/app/api/mcp/route";
import { POST as workflow } from "@/app/api/mcp-workflow/route";
import { MCP_CHECK_ORIGIN, readMcpCheck, runMcpCheck } from "./mcp-endpoint-check";

/** The real route handlers, so the expected answers are the ones the routes give. */
const routes = (async (url: string, init: RequestInit) =>
  (new URL(url).pathname === "/api/mcp" ? mcp : workflow)(new Request(url, init))) as unknown as typeof fetch;

const states = async (fetcher: typeof fetch) => (await runMcpCheck(fetcher)).rows.map((row) => row.state);

afterEach(() => vi.unstubAllEnvs());

describe("MCP endpoint check", () => {
  it("reads both routes' anonymous answers", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
    expect(await states(routes)).toEqual(["answered", "sign-in required"]);
  });

  it("fails a route that is switched off", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "");
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "");
    expect(await states(routes)).toEqual(["failed", "failed"]);
  });

  it("does not take another wall's 401, an empty 200 or no answer for a pass", async () => {
    expect(await states(async () => new Response("", { status: 401 }))).toEqual(["failed", "failed"]);
    expect(await states(async () => new Response("{}", { status: 200 }))).toEqual(["failed", "failed"]);
    expect(await states(async () => { throw new Error("down"); })).toEqual(["failed", "failed"]);
  });

  it("asks the public addresses", async () => {
    const asked: string[] = [];
    await runMcpCheck(async (url) => { asked.push(String(url)); return new Response(null, { status: 500 }); });
    expect(asked).toEqual([`${MCP_CHECK_ORIGIN}/api/mcp`, `${MCP_CHECK_ORIGIN}/api/mcp-workflow`]);
  });

  it("sends nothing outside production", async () => {
    const result = await readMcpCheck({ VERCEL_ENV: "preview" });
    expect(result.checkedAt).toBeNull();
    expect(result.rows.map((row) => row.state)).toEqual(["not checked", "not checked"]);
  });
});
