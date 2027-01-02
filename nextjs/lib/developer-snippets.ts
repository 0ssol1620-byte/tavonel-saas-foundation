/**
 * The first API call, as `/developers` prints it. The landing page shows the same two lines, from
 * this one string, so the two cannot drift.
 */
export const FIRST_CALL = `curl -H "Authorization: Bearer $TAVONEL_API_KEY" \\
  https://tavonel.com/api/v1/documents`;

/*
  Gap #7 (V-7). The same first read, in the four ways a developer actually arrives.

  One cURL block told a Python reader and an agent author to translate it themselves, which is
  the gap every comparable page closes with tabs. What this file does not do is invent an SDK to
  make the tabs look richer: there is no SDK on npm or PyPI -- `lib/docs-content.ts` says so in
  its own words -- so the HTTP tabs use each language's standard library, and the fourth tab is
  the MCP server this repository actually publishes, started from npm at a pinned version.

  Every identifier below is copied from the thing that implements it, and held there by
  `developer-snippets.test.ts`, which reads the OpenAPI document this deployment serves and the
  MCP server's own `TOOLS` table rather than a list retyped in the test:

    - the path and the scope are `GET /api/v1/documents`
    - `workspaceId`, `documents`, `documentId`, `state` and `sourceVersionKey` are that
      operation's documented response
    - `list_sources` and its empty input schema are `public/developer/tavonel-mcp.mjs`

  A field nobody returns cannot be printed here, which is the point of generating the tabs from
  the schemas instead of writing four plausible samples.
*/

const TYPESCRIPT_FIRST_CALL = `const response = await fetch("https://tavonel.com/api/v1/documents", {
  headers: {
    Authorization: \`Bearer \${process.env.TAVONEL_API_KEY}\`,
  },
});
if (!response.ok) {
  const { code } = await response.json();
  throw new Error(\`tavonel_read_refused: \${code}\`);
}

const { workspaceId, documents } = await response.json();
for (const document of documents) {
  console.log(
    workspaceId,
    document.documentId,
    document.state,
    document.sourceVersionKey,
  );
}`;

const PYTHON_FIRST_CALL = `import json
import os
import urllib.request

request = urllib.request.Request(
    "https://tavonel.com/api/v1/documents",
    headers={
        "Authorization": f"Bearer {os.environ['TAVONEL_API_KEY']}"
    },
)
with urllib.request.urlopen(request) as response:
    body = json.load(response)

for document in body["documents"]:
    print(
        body["workspaceId"],
        document["documentId"],
        document["state"],
        document["sourceVersionKey"],
    )`;

/** The npm release the connect steps pin; its tavonel-mcp.mjs is the file /developer/channel.json pins. */
export const MCP_PACKAGE_SPEC = "tavonel-mcp@0.1.6";

export const MCP_REMOTE_URL = "https://tavonel.com/api/mcp";

/* The stdio object /docs/mcp prints for the npm package. Claude Desktop, Claude Code and Cursor take it as it is. */
const MCP_FIRST_CALL = `{
  "mcpServers": {
    "tavonel": {
      "command": "npx",
      "args": ["-y", "${MCP_PACKAGE_SPEC}"],
      "env": {
        "TAVONEL_API_KEY": "tvnl_live_..."
      }
    }
  }
}`;

export type ClientSnippet = { language: string; body: string };
export type ClientSetupEntry = { client: string; where: string; snippets: readonly ClientSnippet[] };

export const MCP_DOCTOR_COMMAND = `npx -y ${MCP_PACKAGE_SPEC} --doctor`;

/* The local (stdio) server, client by client. Codex reads TOML; the values are the same. */
export const LOCAL_CLIENT_SETUP: readonly ClientSetupEntry[] = [
  {
    client: "Claude Desktop",
    where: "Paste into claude_desktop_config.json (Windows: %APPDATA%\\Claude, macOS: ~/Library/Application Support/Claude), then restart the app.",
    snippets: [{ language: "JSON", body: MCP_FIRST_CALL }],
  },
  {
    client: "Claude Code",
    where: "Save as .mcp.json at the root of the project you open.",
    snippets: [{ language: "JSON", body: MCP_FIRST_CALL }],
  },
  {
    client: "Cursor",
    where: "Save as .cursor/mcp.json in your project.",
    snippets: [{ language: "JSON", body: MCP_FIRST_CALL }],
  },
  {
    client: "Codex",
    where: "Add to ~/.codex/config.toml.",
    snippets: [{
      language: "TOML",
      body: `[mcp_servers.tavonel]
command = "npx"
args = ["-y", "${MCP_PACKAGE_SPEC}"]
env = { TAVONEL_API_KEY = "tvnl_live_..." }`,
    }],
  },
];

/* The URL connector with OAuth: no key in any of these. */
export const REMOTE_CLIENT_SETUP: readonly ClientSetupEntry[] = [
  {
    client: "Claude Desktop",
    where: "Settings, Connectors, Add custom connector. Paste this URL, then sign in.",
    snippets: [{ language: "URL", body: MCP_REMOTE_URL }],
  },
  {
    client: "ChatGPT",
    where: "In ChatGPT on the web, open Plugins, select the plus button, then Add custom MCP server. Paste this URL under Connection, set authentication to OAuth, then sign in. OpenAI decides which ChatGPT accounts can add a custom server.",
    snippets: [{ language: "URL", body: MCP_REMOTE_URL }],
  },
  {
    client: "Claude Code",
    where: "Run in a terminal.",
    snippets: [{
      language: "BASH",
      body: `claude mcp add --transport http tavonel ${MCP_REMOTE_URL}
# then run /mcp inside Claude Code and choose tavonel to sign in`,
    }],
  },
  {
    client: "Cursor",
    where: "Save as .cursor/mcp.json in your project, then sign in when Cursor asks. To use a key instead, choose Use MCP read-only scopes when you create it and send it in the Authorization header.",
    snippets: [{
      language: "JSON",
      body: `{
  "mcpServers": {
    "tavonel": {
      "url": "${MCP_REMOTE_URL}"
    }
  }
}`,
    }],
  },
  {
    client: "Codex",
    where: "Add to ~/.codex/config.toml, then run the login command.",
    snippets: [
      { language: "TOML", body: `[mcp_servers.tavonel]
url = "${MCP_REMOTE_URL}"` },
      { language: "BASH", body: "codex mcp login tavonel" },
    ],
  },
];

/** The four tabs `/developers` renders, cURL first because it is the one with no prerequisite. */
export const FIRST_CALL_SNIPPETS: ReadonlyArray<{ language: string; label: string; body: string }> = [
  { language: "bash", label: "cURL", body: FIRST_CALL },
  { language: "typescript", label: "TypeScript", body: TYPESCRIPT_FIRST_CALL },
  { language: "python", label: "Python", body: PYTHON_FIRST_CALL },
  { language: "json", label: "MCP", body: MCP_FIRST_CALL },
];

/** The operation every tab performs, named once for the test that checks them against it. */
export const FIRST_CALL_OPERATION = {
  path: "/documents",
  method: "get",
  scope: "documents:read",
  /** The agent tab reaches the same operation through this tool rather than through HTTP. */
  mcpTool: "list_sources",
  /** The response fields the samples read. Each one is required by the documented schema. */
  fields: ["workspaceId", "documents", "documentId", "state", "sourceVersionKey"],
} as const;
