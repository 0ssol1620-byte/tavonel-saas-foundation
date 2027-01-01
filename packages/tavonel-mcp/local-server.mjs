/**
 * The npm package's stdio server: tavonel-mcp.mjs plus discover_local_sources.
 *
 * tavonel-mcp.mjs stays the byte-identical distribution file. This wraps its request handler, so its nine tools
 * behave exactly as they do alone, and the local tool exists only where the package runs on a person's computer.
 */
import { assertReadOnly, createClient, createServer, loadConsumerContext, READ_ONLY_TOOL_ANNOTATIONS } from "./tavonel-mcp.mjs";
import { callLocalDiscovery, LOCAL_TOOL_DEFINITION, LOCAL_TOOL_NAME } from "./local-discovery.mjs";

export function withLocalDiscovery(handle, { context = null, options } = {}) {
  return async (message) => {
    if (message?.method === "tools/call" && message.params?.name === LOCAL_TOOL_NAME) {
      // A configured consumer context binds API requests. This tool makes none, so it cannot be bound: refuse.
      const result = context
        ? { content: [{ type: "text", text: "LOCAL_DISCOVERY_UNAVAILABLE: a consumer context is configured and cannot cover a local scan" }], isError: true }
        : await callLocalDiscovery(message.params.arguments, options);
      return { jsonrpc: "2.0", id: message.id, result };
    }
    const response = await handle(message);
    if (message?.method === "tools/list") {
      response.result.tools.push({ ...LOCAL_TOOL_DEFINITION, annotations: { ...READ_ONLY_TOOL_ANNOTATIONS } });
    }
    if (message?.method === "initialize") {
      response.result.instructions += ` ${LOCAL_TOOL_NAME} counts documents in folders the person allowed on this computer; it returns no name, path or content.`;
    }
    return response;
  };
}

async function main() {
  assertReadOnly();
  const context = await loadConsumerContext(process.env);
  const handle = withLocalDiscovery(
    createServer({ call: createClient({ baseUrl: process.env.TAVONEL_BASE_URL, apiKey: process.env.TAVONEL_API_KEY, context }) }),
    { context },
  );
  const write = (response) => process.stdout.write(`${JSON.stringify(response)}\n`);

  let buffer = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line.length === 0) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      const response = await handle(message);
      if (response) write(response);
    }
  }
}

if (process.argv[1] && process.argv[1].split(/[\\/]/).pop() === "local-server.mjs") await main();
