# MCP Registry domain authentication — tavonel.com

Tavonel is registered in the MCP Registry under the domain `tavonel.com`.
The registry proves the domain belongs to Tavonel by fetching one public
line from `https://tavonel.com/.well-known/mcp-registry-auth` and checking
it against the key used at `mcp-publisher login` time. This document is
the whole flow: what lives where, how to rotate it, and what is still
blocked.

## What is published

- **Public proof** — `nextjs/public/.well-known/mcp-registry-auth`, one line:
  `v=MCPv1; k=ed25519; p=<base64 of the raw 32-byte Ed25519 public key>`
  The file is committed and public by design, exactly like
  `security.txt` in the same directory. The body is at most 4096 bytes.
- **Serving** — the file is served as a static file from `public/`, and
  `nextjs/next.config.mjs` adds an explicit `headers()` entry for the exact
  path `/.well-known/mcp-registry-auth`: `Content-Type: text/plain;
  charset=utf-8` and `Cache-Control: no-store`, so a rotated proof is
  never served stale and the response is never redirected. No redirect
  is added, and nothing relies on `www` (which 308s to the apex).
- **Server draft** — `server.json` at the repository root, `$schema`
  `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`,
  name `com.tavonel/tavonel`, title `Tavonel`, version `0.1.5` (it carries the page-seal v2_2 `icons` added in 0.1.2 -- `https://tavonel.com/brand/page-seal-v22-1024.png`, `-128.png` and `.svg`; the npm package it lists is also 0.1.5). The
  description is 78 characters, under the 100-character limit.

## The private key — where it lives, and only that

The private key is **not** in this repository, not in `ai_hub`, and not in
any chat log. It lives only here:

- `C:\Users\yspow\.tavonel\mcp-registry\tavonel-mcp-registry-auth.pem`
- A `README.txt` next to it says the same: secret, needed later for
  `mcp-publisher login http --domain tavonel.com`.

`.gitignore` refuses `*.pem` and `*.key`, so even a copy dropped into the
repo by mistake cannot be committed. Never paste the key into a chat,
a ticket, or a public repo. If it is ever exposed, rotate immediately
(see below). If it is lost, rotate — the old key cannot be recovered.

## Generate / rotate

From `nextjs/`:

```powershell
node scripts/mcp-registry/generate-mcp-registry-auth.mjs --private-key C:\Users\yspow\.tavonel\mcp-registry\tavonel-mcp-registry-auth.pem
```

The script uses Node `crypto` only (no openssl), writes the public proof
and the private PEM, and prints only the public proof line. It refuses
to overwrite either file without `--force`, so a re-run cannot silently
invalidate the key `mcp-publisher login` already uses. Rotation is the
same command with `--force`, then commit the new proof file and redeploy
before logging in with the new key.

## Validate and test

```powershell
node scripts/mcp-registry/validate-mcp-registry-auth.mjs
pnpm vitest run lib/mcp-registry-auth.test.ts
```

The validator checks the proof line's shape and size, that its base64
payload decodes to exactly 32 bytes, and that `server.json` carries the
required schema fields. The vitest suite pins the same checks against
the files as committed.

Local serving check (after `pnpm install`, from `nextjs/`):

```powershell
pnpm build
pnpm start --port 3000
curl.exe -i http://localhost:3000/.well-known/mcp-registry-auth
```

Expect `200`, `Content-Type: text/plain`, `Cache-Control: no-store`,
no redirect, and a body identical to the proof file.

## What `server.json` lists, and what the registry lists

`server.json` carries one `packages` entry and one `remotes` entry:

- `packages`: the npm package `tavonel-mcp` 0.1.6 (stdio, published 2027-01-02); 0.1.0 has been on
  npm since 2026-12-10. The registry lists it as `com.tavonel/tavonel`.
- `remotes`: a `streamable-http` entry for the public read-only endpoint
  `https://tavonel.com/api/mcp`, in the only shape the 2025-12-11 schema defines
  (`type` and `url`). It names no sign-in: the schema has no field for OAuth, and a client
  finds the sign-in from the endpoint's own 401 challenge. The separate workflow connector
  at `/api/agent-mcp` is an owner/admin OAuth connection behind flags and a cohort, so it is
  deliberately not listed.

The registry's copy changes only when `mcp-publisher publish` runs. Editing this file
publishes nothing. As checked on 2026-12-25, npm's latest is 0.1.5 (published 2026-12-24) and
the registry's latest record is also 0.1.5 (published 2026-12-24 22:02 UTC), which lists npm
0.1.5 and the `remotes` entry. On npm, 0.1.4 is deprecated in favor of 0.1.5.

As checked on 2027-01-02, npm's latest is 0.1.6 (published 2027-01-02) and the registry's latest
record is still 0.1.5. `server.json` carries 0.1.6; the registry publish is still pending.

## Login / publish — separate approval

`mcp-publisher login http --domain tavonel.com` and any publish step
need separate user approval. The 0.1.5 record was published on
2026-12-24 22:02 UTC; publishing a new version takes the same approval.
