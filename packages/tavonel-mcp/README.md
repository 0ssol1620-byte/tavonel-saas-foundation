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

## Errors and the C1 reader

A failed tool call returns `isError: true` with the API's own status and code in
`API_ERROR_<status>: <code>` form — for example
`API_ERROR_403: CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE`,
`API_ERROR_403: CONNECTOR_SOURCE_ACCESS_DENIED`, and
`API_ERROR_503: CONNECTOR_SOURCE_ACCESS_UNAVAILABLE`.

`ask_world` sends only `{ question }` and never opts into the C1 Ask reader. A
`reader` argument is refused as
`INPUT_INVALID: ask_world has no argument "reader"`, so the reader and its
`SOTA_READER_CONFIG_INVALID` response cannot be reached from this package.

## Checks

```sh
npm test            # syntax checks, stdio smoke test, end-to-end run against a local mock API
node scripts/e2e.mjs --live      # all nine tools against the live API (see below)
node tavonel-mcp.mjs --version
node tavonel-mcp.mjs --doctor   # needs a valid TAVONEL_API_KEY; checks the live deployment
```

`scripts/e2e.mjs` (in the repository, not in the published tarball) spawns the
bin wrapper and calls all nine tools over stdio. The offline run proves what the
server sends and how it handles answers; it says nothing about the deployed API.
The `--live` run needs `TAVONEL_API_KEY` and one active World. It only reads,
spends query allowance on one `search_world` and one `ask_world`, and prints
verdicts, never response content.

## Development

`tavonel-mcp.mjs` is a byte-identical copy of
`nextjs/public/developer/tavonel-mcp.mjs` (its hash is pinned by
`nextjs/public/developer/channel.json`). Never edit the copy by hand — run
`npm run sync` after the source changes and commit the result.

## MCP Registry

`package.json` carries `"mcpName": "com.tavonel/tavonel"` and version `0.1.4`,
matching the `server.json` entry. Publish the package to npm first, then
publish the registry entry with `mcp-publisher` — the registry verifies the
`mcpName` inside the published tarball, and the versions must match exactly.
