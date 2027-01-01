import { after } from "next/server";

/*
  s59 P2-14. /api/mcp has maxDuration = 60, and a call the platform kills there writes no SLI line and no audit row: nothing
  says which tool it was. This timer fires first and writes one line with the tool's name and the time spent.

  The line holds the event, a label and two numbers. Never an argument, a result, a token or a workspace: the caller passes the
  tool label from the closed tables ("unknown" otherwise), and anything not shaped like one is written as "unknown".

  `after()` clears the timer once the response is done. Outside a request scope it throws, and nothing is left armed.
  It cannot fire while synchronous work holds the event loop; that case still shows only as the platform's timeout.
*/
export const REMOTE_MCP_WATCHDOG_MS = 50_000;

export function watchRemoteMcpCall(tool: string): void {
  const started = performance.now();
  const label = /^[a-z_/]{1,64}$/.test(tool) ? tool : "unknown";
  const timer = setTimeout(() => {
    try {
      console.error(JSON.stringify({ event: "remote_mcp_call_near_timeout", tool: label, elapsedMs: Math.round(performance.now() - started), limitMs: 60_000 }));
    } catch { /* telemetry never breaks an answer */ }
  }, REMOTE_MCP_WATCHDOG_MS);
  timer.unref?.();
  try { after(() => clearTimeout(timer)); } catch { clearTimeout(timer); }
}
