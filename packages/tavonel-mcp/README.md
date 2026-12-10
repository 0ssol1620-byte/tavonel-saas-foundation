# tavonel-mcp

Tavonel MCP server (stdio): read-only access to a compiled knowledge World.
The published name for the MCP Registry is `com.tavonel/tavonel`.

## Install

```sh
npm install -g tavonel-mcp
# or run without installing
npx -y tavonel-mcp
```

Requires Node.js >= 20. No runtime dependencies.

## Run

```sh
export TAVONEL_BASE_URL="https://tavonel.com"  # default
export TAVONEL_API_KEY="<your key>"            # read-only key from Tavonel
tavonel-mcp
```

Wire it into an MCP client as a stdio server:

```json
{
  "mcpServers": {
    "tavonel": {
      "command": "npx",
      "args": ["-y", "tavonel-mcp"],
      "env": { "TAVONEL_API_KEY": "<your key>" }
    }
  }
}
```

Tools (9, all read-only): `list_sources`, `list_worlds`, `get_world`,
`search_world`, `ask_world`, `get_object`, `get_relation`, `get_evidence`,
`download_package`.

## Checks

```sh
npm test            # syntax checks + stdio smoke test (initialize + tools/list, no network)
node tavonel-mcp.mjs --version
node tavonel-mcp.mjs --doctor   # needs a valid TAVONEL_API_KEY; checks the live deployment
```

## Development

`tavonel-mcp.mjs` is a byte-identical copy of
`nextjs/public/developer/tavonel-mcp.mjs` (its hash is pinned by
`nextjs/public/developer/channel.json`). Never edit the copy by hand — run
`npm run sync` after the source changes and commit the result.

## MCP Registry

`package.json` carries `"mcpName": "com.tavonel/tavonel"` and version `0.1.0`,
matching the `server.json` entry. Publish the package to npm first, then
publish the registry entry with `mcp-publisher` — the registry verifies the
`mcpName` inside the published tarball, and the versions must match exactly.
