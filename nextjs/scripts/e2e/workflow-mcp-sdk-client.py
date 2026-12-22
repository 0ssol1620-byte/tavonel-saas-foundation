"""W35-08e: a long-lived OFFICIAL MCP SDK client session for the Workflow Control MCP E2E (lib/workflow-mcp-epoch.e2e.test.ts).

usage (venv python, isolated): python -I workflow-mcp-sdk-client.py <mcp url> <bearer token>

It opens ONE Streamable HTTP session (initialize handshake included) and then answers one JSON command per stdin line with one JSON line on
stdout, so the Node side can interleave real tool calls with the trusted approval step that no tool can perform:
  {"op": "list_tools"}                        -> {"tools": [...]}
  {"op": "call", "tool": "...", "args": {...}} -> {"isError": bool, "structured": {...}, "text": [...]}
  {"op": "close"}
Nothing here reads a secret from anywhere but argv; the token is a test token minted by the E2E's own issuer.
"""
import asyncio
import json
import sys

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client


def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


async def main(url, token):
    async with streamablehttp_client(url, headers={"Authorization": f"Bearer {token}"}) as (read, write, _):
        async with ClientSession(read, write) as session:
            init = await session.initialize()
            emit({"ready": True, "server": init.serverInfo.name, "protocol": init.protocolVersion})
            loop = asyncio.get_running_loop()
            while True:
                line = await loop.run_in_executor(None, sys.stdin.readline)
                if not line:
                    break
                cmd = json.loads(line)
                try:
                    if cmd["op"] == "close":
                        break
                    if cmd["op"] == "list_tools":
                        res = await session.list_tools()
                        emit({"tools": [t.name for t in res.tools]})
                    elif cmd["op"] == "call":
                        res = await session.call_tool(cmd["tool"], cmd.get("args", {}))
                        emit({
                            "isError": bool(res.isError),
                            "structured": res.structuredContent,
                            "text": [c.text for c in res.content if hasattr(c, "text")],
                        })
                    else:
                        emit({"error": f"unknown op {cmd['op']}"})
                except Exception as exc:  # the E2E must see an SDK-level failure, not hang
                    emit({"error": f"{type(exc).__name__}: {str(exc)[:300]}"})


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    asyncio.run(main(sys.argv[1], sys.argv[2]))
