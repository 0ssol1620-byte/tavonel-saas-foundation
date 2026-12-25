/*
  /status: the two public MCP endpoints, asked one anonymous `initialize` each when the page renders.

  It goes no further than the handshake: no token is sent and no tool is called. /api/mcp answers it
  with its server info; /api/mcp-workflow refuses it with its own bearer challenge, which shows the
  route answers and nothing about what sits behind sign-in.

  Only the production deployment asks, so previews and CI never send a request to the live site.
  A result is held for a minute, so page views do not turn into one request each.
*/
export const MCP_CHECK_ORIGIN = "https://tavonel.com";
export const MCP_CHECK_TIMEOUT_MS = 5_000;
const CACHE_MS = 60_000;

export type McpCheckRow = {
  path: "/api/mcp" | "/api/mcp-workflow";
  label: string;
  state: "answered" | "sign-in required" | "failed" | "not checked";
  detail: string;
};
export type McpCheck = { checkedAt: string | null; rows: McpCheckRow[] };

const TARGETS = [
  { path: "/api/mcp", label: "Read-only MCP" },
  { path: "/api/mcp-workflow", label: "Workflow MCP" },
] as const;

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tavonel-status", version: "1" } },
});

async function check({ path, label }: (typeof TARGETS)[number], fetcher: typeof fetch): Promise<McpCheckRow> {
  const started = Date.now();
  try {
    const response = await fetcher(`${MCP_CHECK_ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: INITIALIZE,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(MCP_CHECK_TIMEOUT_MS),
    });
    const took = `in ${Date.now() - started} ms`;
    if (path === "/api/mcp" && response.status === 200) {
      const body = (await response.json().catch(() => null)) as { result?: { serverInfo?: unknown } } | null;
      if (body?.result?.serverInfo) {
        return { path, label, state: "answered", detail: `answered the MCP initialize handshake ${took}` };
      }
    }
    // The challenge has to be this route's own: a proxy or a deployment wall also answers 401.
    if (path === "/api/mcp-workflow" && response.status === 401
      && response.headers.get("www-authenticate")?.includes("/api/mcp-workflow/metadata")) {
      return { path, label, state: "sign-in required", detail: `refused an anonymous request with its sign-in challenge ${took}, as expected` };
    }
    return { path, label, state: "failed", detail: `did not give the expected answer (HTTP ${response.status})` };
  } catch {
    return { path, label, state: "failed", detail: "the request got no answer" };
  }
}

export async function runMcpCheck(fetcher: typeof fetch = fetch, now = new Date()): Promise<McpCheck> {
  return { checkedAt: now.toISOString(), rows: await Promise.all(TARGETS.map((target) => check(target, fetcher))) };
}

let held: { at: number; result: Promise<McpCheck> } | null = null;

export function readMcpCheck(env: Readonly<Record<string, string | undefined>> = process.env): Promise<McpCheck> {
  if (env.VERCEL_ENV !== "production") {
    return Promise.resolve({
      checkedAt: null,
      rows: TARGETS.map((target) => ({ ...target, state: "not checked", detail: "only the production deployment sends this check" })),
    });
  }
  if (!held || Date.now() - held.at >= CACHE_MS) held = { at: Date.now(), result: runMcpCheck() };
  return held.result;
}
