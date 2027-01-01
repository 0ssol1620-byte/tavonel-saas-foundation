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

Tools (10, all read-only). Nine read a compiled World: `list_sources`,
`list_worlds`, `get_world`, `search_world`, `ask_world`, `get_object`,
`get_relation`, `get_evidence`, `download_package`.

The tenth, `discover_local_sources`, counts local documents. It is in this
package from 0.1.6; the hosted server does not have it.

## Counting local documents

`discover_local_sources` counts what is in folders on your computer: file types,
numbers, sizes, a rough page estimate, exact duplicates, files over the 25 MiB
upload limit (5 MiB for `.md`, `.txt`, `.csv` and `.json`), and skipped entries. It uploads, compiles and changes nothing.

It reads nothing until you name the folders:

```json
"env": { "TAVONEL_LOCAL_ROOTS": "/home/me/contracts" }
```

Separate several folders with `:` (macOS, Linux) or `;` (Windows). A whole
drive, your home folder or anything above it, system folders, network (UNC)
paths, and sensitive or hidden folders are refused. A `path` argument can only
narrow the scope you set. No API key is needed for this tool.

- The result has no file name, folder name, path or content. It does go to the
  AI host that called the tool, so that host learns the counts.
- Symbolic links and junctions are not followed.
- Sensitive names (keys, `.env`, cookies, password and credential files),
  hidden entries, dependency and system folders are skipped without being
  opened. The rules look at names only, not at what is inside a file.
- Files of equal size are read and hashed on your computer to count duplicates.
  Pass `detect_duplicates: false` to open no file at all. A mapped network drive
  or a cloud-synced folder may fetch a file when it is read.
- Depth (8 by default, 16 at most), entries (10,000; 50,000), time (20 s) and
  hashed bytes (512 MiB) are bounded. `complete: false` means a bound was hit.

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

`package.json` carries `"mcpName": "com.tavonel/tavonel"` and version `0.1.6`,
matching the `server.json` entry. Publish the package to npm first, then
publish the registry entry with `mcp-publisher` — the registry verifies the
`mcpName` inside the published tarball, and the versions must match exactly.
