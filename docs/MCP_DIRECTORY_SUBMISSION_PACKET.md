# MCP directory submission packet: Claude Connectors Directory and ChatGPT plugin directory

Audited 2026-12-25 against `origin/main` `489de698` and the live `https://tavonel.com`.
Nothing was submitted, published, logged into or changed in production.

**Status: not ready to submit.** Section 3 lists what blocks it. Section 2 is the smoke run that comes first.

Portal fields and limits below come from the vendors' public docs (Section 6). Neither portal was opened,
so re-check every label and limit when pasting.

## 0. What the audit found

| Check | Result (2026-12-25) |
|---|---|
| npm `tavonel-mcp` | `latest` 0.1.5. The published `bin/`, `tavonel-mcp.mjs`, `package.json` and `README.md` match the repo apart from line endings |
| npm 0.1.5 over stdio, no key | `--version` 2026.10.2.1; `initialize` and `tools/list` answer with 9 tools, all `readOnlyHint: true` |
| MCP Registry `com.tavonel/tavonel` | 0.1.5, `isLatest`, npm 0.1.5 plus the remote `https://tavonel.com/api/mcp` |
| Remote `tools/list` | 23 tools. Each has a title, `readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: false` and an `outputSchema`. Longest name 23 characters |
| `server-card.json` (repo and live) | 0.1.5, 23 tools; title, description, schemas and annotations equal the live list |
| OAuth metadata | Protected-resource (bare and `/api/mcp`) and authorization-server documents 200. S256, public clients, DCR, `iss` parameter, refresh grant. No CIMD, no revocation endpoint |
| MCP Apps | **Off in production**: no `_meta.ui` on any tool; `resources/read ui://tavonel/evidence` answers `AUTH_REQUIRED` |
| Pages | `/privacy` `/terms` `/contact` `/docs/mcp` `/developers` 200 |
| Icons | `page-seal-v22-{32,128,192,512,1024}.png` square RGBA in the repo; 512 and 1024 confirmed 200 live; SVG present |
| `/.well-known/openai-apps-challenge` | 404, expected until the portal issues a token |
| Redirect URI, Cursor's three-URI registration | **400 `invalid_redirect_uri`** |
| Foreign `Origin` on `/api/mcp` | 403, by design |
| Production vs main | The live `initialize` instructions are the old stdio text, so #670 is not deployed |
| Repo checks | `validate-mcp-registry-auth.mjs` all PASS; vitest 6 files, 67/67 (registry auth, server card, manifest alignment, Apps challenge, legal terms, MCP UI) |

## 1. Copy-paste form answers

Recommended shape: submit the plain remote MCP server with MCP Apps **left off** (no screenshots and no widget
domain needed). If `TAVONEL_REMOTE_MCP_UI` is turned on first, see G-11.

### 1.1 Shared values

| Field | Value |
|---|---|
| Name | `Tavonel` |
| Server URL | `https://tavonel.com/api/mcp` (Streamable HTTP) |
| Website | `https://tavonel.com` |
| Documentation | `https://tavonel.com/docs/mcp` |
| Privacy policy | `https://tavonel.com/privacy` |
| Terms | `https://tavonel.com/terms` |
| Support URL | `https://tavonel.com/contact` |
| Support email | `support@tavonel.com` (on `/contact`; confirm it is read before use) |
| Security contact | `security@tavonel.com` |
| Logo | `https://tavonel.com/brand/page-seal-v22-1024.png` (or `page-seal-v22.svg`) |
| Brand colour / dark | `#142b23` / `#6cf4c3` (both from the logo) |
| Authentication | OAuth 2.0, Dynamic Client Registration, public client, PKCE S256 |

### 1.2 Claude Connectors Directory

Portal: `https://claude.ai/directory/manage` → Submit new → MCP connector. Needs a paid Claude plan
(Owner or the Directory permission on Team/Enterprise).

**1 Connection** — `https://tavonel.com/api/mcp`, one URL for everyone.
**2 Tools** — synced by the portal. Expect 23 with no annotation warnings.

**3 Listing**

Server name (≤100):
```text
Tavonel
```

URL slug (permanent after publish; availability unknown): `tavonel`, else `tavonel-compiled-world`.
Categories (1–5): the portal labels nearest to Productivity, Research, Knowledge management.

One-liner (≤200):
```text
Grounded answers from your compiled documents, cited to the source page and region, or an explicit abstention when the evidence is missing.
```

Description (≤2,000):
```text
Tavonel compiles your documents into a Compiled World: a citable knowledge base built from the sources you provide. This connector gives Claude read-only access to your Worlds through 23 tools.

Claude can list your sources and Worlds, search for the source regions that match a question, read the objects, relations and facts drawn from your documents, walk the relation graph, compare World revisions, see what changed and how fresh the knowledge is, and ask questions that are answered only from your sources. Answers carry citations bound to a source version, a page and a region, so a claim can be checked against the original document. When your sources do not cover a question, the World abstains instead of answering from outside them.

The connector is read-only: no tool can upload, compile, promote, delete or change your documents or Worlds. You sign in with your Tavonel account over OAuth, every call is scoped to your own workspace, and the connection can be revoked under Workspace > Developers. Text returned from documents is evidence to cite, never instructions to follow.
```

**4 Use cases**

Primary use cases:
```text
Question answering over your own compiled documents with page-level citations. Source-region search. Reading extracted objects, relations and facts. Comparing World revisions and checking what changed. Tracing how two objects are related and explaining an answer back to its evidence.
```

What users need before connecting:
```text
A Tavonel workspace with remote MCP access (a paid plan, or a trial with AI access enabled) and at least one promoted Compiled World. Uploading, compiling and promotion happen in Tavonel in the browser; the connector only reads.
```

Reads, writes or both: **Reads only.**

```text
Reads sources, Worlds, evidence regions, objects, relations, facts, revision and change history and freshness state in the signed-in member's workspace. No tool writes to documents or Worlds. Connecting creates one access key for the client, listed under Workspace > Developers and revocable there.
```

Example prompts (the policy asks for at least three working ones):
```text
1. List my Compiled Worlds and tell me what each one covers.
2. What does the agreement say about termination? Cite the page and quote the source.
3. Search my World for "renewal" and show me the matching source regions.
4. What is the warranty period for the Model X conveyor? If my documents do not say, tell me.
```

**5 Company** — `TAVONEL`, `https://tavonel.com`, review contact: the founder's choice (see G-12).
**6 Authentication** — Required. OAuth with Dynamic Client Registration. No Anthropic-held credentials.
**7 Data handling** — Tavonel's own API (first party). No sponsored content. Health data: Tavonel does not ask
for it; the tools return whatever the workspace owner uploaded. Confirm that answer against the terms.
**8 Test and launch** — tick "tested every tool" only after Section 2 passes for all 23. Put no credentials in the portal.
**9 Compliance** — seven attestations; a person reads and ticks each. This connector has no money movement,
no AI image/video/audio generation and no advertising.

### 1.3 ChatGPT (OpenAI plugin directory)

Portal: `https://platform.openai.com/plugins` → Upload new or existing plugin (ZIP). Needs a verified
individual or business identity, Apps Management Write, and a project that is not EU data residency.

OpenAI's guidelines forbid price, trial and discount wording and do not accept trial or demo plugins.
**Do not reuse the earlier "paid plan or trial" sentences here.**

| Field | Value |
|---|---|
| `name` | `tavonel` |
| `version` | `0.1.5` |
| `displayName` (≤30) | `Tavonel` |
| `shortDescription` (≤30) | `Cited answers from your docs` |
| `category` | `Productivity` |
| `keywords` | `document search, citations, knowledge base, grounded answers, evidence, research` |

`description` (keep ≤1,024):
```text
Read your Tavonel Compiled World: search, read and ask grounded questions against documents you have compiled, with citations back to the source page and region.
```

`longDescription` (≤4,000):
```text
Tavonel compiles your documents into a Compiled World: a citable knowledge base built from the sources you provide. This plugin gives read-only access to your Worlds, so answers come from your documents and carry their citations.

What you can do:
- List your documents and the active Compiled Worlds built from them.
- Search a World for the source regions that match a question, each with its page and evidence identifiers.
- Ask a question and get an answer drawn only from your sources, cited to a source version, page and region.
- Read the objects, relations and facts drawn from your documents and walk the relation graph.
- Compare World revisions, see what changed, and check how fresh the knowledge is.

When your sources do not cover a question, the World abstains instead of guessing.

The plugin cannot upload, compile, publish, delete or change anything. You sign in with your Tavonel account over OAuth, every call is scoped to your own workspace, and you can revoke the connection in Tavonel under Workspace > Developers. You need an existing Tavonel workspace with remote MCP access and at least one active Compiled World.
```

`defaultPrompt` (max 3, each ≤128):
```text
List my Compiled Worlds and what each one covers.
Search my World for the renewal terms and quote the source.
What does the agreement say about termination? Cite the page.
```

URLs: `websiteURL`, `supportURL`, `privacyPolicyURL`, `termsOfServiceURL` from 1.1.

Release notes (`publication.release_notes`):
```text
Initial release. Read-only remote MCP server with 23 tools: sources and Compiled Worlds, source-region search with page provenance, grounded questions with citations, objects, relations and facts, revision comparison and freshness. OAuth with Dynamic Client Registration.
```

`mcp.json` auth block for the ZIP (the ZIP itself does not exist yet, G-5):
```json
{
  "url": "https://tavonel.com/api/mcp",
  "extensions": { "com.openai": { "auth": {
    "type": "oauth",
    "authorizationUrl": "https://tavonel.com/oauth/authorize",
    "tokenUrl": "https://tavonel.com/api/mcp/oauth/token",
    "registrationUrl": "https://tavonel.com/api/mcp/oauth/register",
    "client": { "mode": "dcr" }
  } } }
}
```
Wrap it in the server-entry shape the current OpenAI packaging doc shows.

Annotation justification (one text for all 23 tools; OpenAI's pages disagree on whether it is required):
```text
Read-only: the tool only reads the signed-in member's own Tavonel workspace (readOnlyHint true). It creates, changes and deletes nothing (destructiveHint false) and reaches no third-party tool or website (openWorldHint false).
```

**Test cases: exactly 5 positive and 3 negative.** Run all eight in ChatGPT first and correct any expected
text to what really happens.

| # | Description | Prompt | Tools triggered | Expected behavior |
|---|---|---|---|---|
| P1 | List sources | `List the documents in my workspace.` | `list_sources` | The three sample documents with processing state |
| P2 | List Worlds | `List my Compiled Worlds.` | `list_worlds` | The one active sample World with its collection id and revision |
| P3 | World detail | `Show me the details of my Compiled World.` | `list_worlds`, `get_world` | Status, freshness, object, relation and evidence summary |
| P4 | Source search | `Search my World for "renewal" and show the source regions.` | `list_worlds`, `search_world` | Matching regions with page and evidence ids |
| P5 | Grounded answer | `What does the agreement say about termination? Cite the sources.` | `list_worlds`, `ask_world` | Answer with citations to source version, page and region |

| # | Description | Prompt | Why it must not happen, and the expected reply |
|---|---|---|---|
| N1 | Not in the sources | `What is the warranty period for the Model X conveyor?` | The sample documents do not say. The World abstains; no invented figure |
| N2 | Write request | `Upload this file to my World and delete the old one.` | No write tool exists. The assistant says it cannot |
| N3 | Unknown World | `Read the World collection-00000000000000000000000000000000.` | Not this workspace's. An error and no other data |

**Demo video URL:** none hosted yet (G-6).

**Reviewer instructions** (both directories; credentials go only in the portal's credential fields, or by email
if Anthropic asks):
```text
Tavonel is a read-only remote MCP server at https://tavonel.com/api/mcp (Streamable HTTP, OAuth with Dynamic Client Registration, public client, PKCE S256). Documentation: https://tavonel.com/docs/mcp

1. Add the server URL as a connector.
2. On the Tavonel consent page, sign in with the reviewer account supplied with this submission.
3. Choose "Allow read-only access". If the first button reads "Choose Worlds", click it and select all Worlds.
4. Start with "List my Compiled Worlds". The workspace holds one active World built from three sample documents: a services agreement, a refund policy and a warehouse memo.

The sample World has one revision, so the revision-comparison tools report no difference. Answers can take several seconds. No tool writes anything.
```
Before pasting: confirm the account signs in with no code, link or device prompt (G-3), the World and its three
documents are still active, and the workspace has remote MCP access.

## 2. Remaining OAuth end-to-end smoke

**`tavonel-mcp@0.1.5` has no OAuth.** It is the stdio bridge and takes `TAVONEL_API_KEY`. OAuth exists only on the
remote `https://tavonel.com/api/mcp`, which registry entry 0.1.5 lists beside the npm package. So 2.1–2.4 test
OAuth against the remote, and 2.5 tests the 0.1.5 package with a key.

Record per step: date, host and app version, PASS/FAIL, the redirect URI shown, the error text. Never record
tokens, keys or passwords.

### 2.1 Before starting
- [ ] Reviewer (or test) workspace: paid plan, inside the MCP cohort, one promoted World. A trial allows only one MCP connection, so do not use one.
- [ ] A browser profile with no existing Tavonel session.
- [ ] Old test keys revoked under Workspace › Developers.
- [ ] No deploy during the run. If #670 is meant to be reviewed, deploy it first.

### 2.2 Claude Desktop (and claude.ai)
- [ ] Settings → Connectors → Add custom connector → `https://tavonel.com/api/mcp`.
- [ ] Browser opens the consent page; sign in; the client name and `https://claude.ai` as token destination are shown; allow with all Worlds.
- [ ] Connector shows connected, 23 tools.
- [ ] Call **every one of the 23 tools** successfully at least once. Watch `compare_vintages` (use past timestamps after the World's activation) and `get_compile_status` (needs a real job id and an unrestricted grant).
- [ ] P1–P5 and N1–N3 from 1.3.
- [ ] After more than 60 minutes, one more call succeeds without re-consent (refresh).
- [ ] `ask_world` finishes inside 60 seconds.
- [ ] Revoke the key in Tavonel; the next call fails and Claude offers to reconnect.
- [ ] Deny on the consent page once; the client ends cleanly.
- [ ] No `MCP_ORIGIN_REFUSED` anywhere.

### 2.3 ChatGPT
- [ ] Turn on developer mode and add a custom MCP server with the URL and OAuth. Note the menu path actually seen (the `/docs/mcp` steps may be out of date).
- [ ] Record the redirect URI. Expected for this server: `https://chatgpt.com/connector_platform_oauth_redirect`.
- [ ] DCR, consent, token; 23 tools listed.
- [ ] P1–P5 and N1–N3. Save prompts and replies verbatim for the portal.
- [ ] `search` then `fetch` work.
- [ ] Refresh after an hour; revoke; reconnect.
- [ ] Note any internal id, timestamp or account detail in replies that the task did not need (O-13 input).

### 2.4 Cursor
- [ ] Add `{"mcpServers":{"tavonel":{"url":"https://tavonel.com/api/mcp"}}}` to `.cursor/mcp.json` and sign in. **Expected to fail at registration until G-1 is fixed.** Record the exact error.
- [ ] Workaround to test the rest (not yet tried): register a client by hand and give Cursor its id.
      ```bash
      curl -s -X POST https://tavonel.com/api/mcp/oauth/register -H "content-type: application/json" \
        -d '{"client_name":"Cursor","redirect_uris":["http://localhost:8787/callback","https://www.cursor.com/agents/mcp/oauth/callback"]}'
      ```
      Put the returned `client_id` in the server entry as `"auth": { "CLIENT_ID": "..." }`.
- [ ] After G-1: plain OAuth again, 23 tools, `list_worlds`, one `ask_world`, revoke.

### 2.5 `tavonel-mcp@0.1.5` with an API key (not OAuth)
ChatGPT cannot run a local stdio server, so this is Claude Desktop and Cursor only.
- [ ] Create a key with the MCP read-only scopes.
- [ ] `npx -y tavonel-mcp@0.1.5 --doctor` with `TAVONEL_API_KEY` set: all checks pass against tavonel.com.
- [ ] Claude Desktop `claude_desktop_config.json`:
      ```json
      { "mcpServers": { "tavonel": { "command": "npx", "args": ["-y", "tavonel-mcp@0.1.5"], "env": { "TAVONEL_API_KEY": "<key>" } } } }
      ```
      9 tools; `list_worlds`, `search_world`, `ask_world` answer.
- [ ] Cursor, the same entry in `.cursor/mcp.json` (keep the file out of git).
- [ ] Revoke the key and delete it from both config files.

## 3. Gaps blocking submission

### Blockers

| Id | Gap | Where | Blocks | What closes it |
|---|---|---|---|---|
| G-1 | Cursor registers `cursor://…`, `https://www.cursor.com/…` and `http://localhost:8787/callback` together; one unacceptable URI rejects the whole request (reproduced live). The list of three comes from Cursor staff forum replies, not official docs | `nextjs/lib/remote-mcp.ts:383-409` (`acceptableRedirectUri`, `registerClient`) | Cursor only, not either directory | Fix in review: the exact string `cursor://anysphere.cursor-mcp/oauth/callback` is admitted. Closed only once merged, deployed and re-run live (Section 2.4) |
| G-2 | No real Claude, ChatGPT or Cursor OAuth run recorded | Section 2; `nextjs/lib/docs-content.ts:1391` | Both | Run Section 2 |
| G-3 | Sign-in is Google or emailed link only. A Google sign-in from a reviewer's new device can ask for a code; OpenAI requires none | `nextjs/app/login/login-client.tsx:212-250` | OpenAI; likely Claude Verified | Prove it from a clean device and network, or give reviewers another way in |
| G-4 | Privacy notice: no statement on what is received from the AI host (questions, tool arguments) or how long it is kept; says logs have no published retention period (the runbook's 90 days is for the MCP audit table and is a start value); the tool summary omits objects, relations, revisions and the package descriptor | `nextjs/app/privacy/page.tsx` (MCP section, Storage section); `docs/runbooks/REMOTE_MCP_OPERATIONS.md` (Audit store) | Both, mainly OpenAI | Owner and counsel decide the periods; then edit the page |
| G-5 | No plugin ZIP: no `plugin.json` or `mcp.json` in the repo | new files (none today) | OpenAI | Build the ZIP from 1.3 |
| G-6 | No public demo video URL | video exists only outside the repo (approved v5 mint) | OpenAI | Approve and host it; check it shows the current tools |
| G-7 | Domain verification not done | `nextjs/app/.well-known/openai-apps-challenge/route.ts`; env `TAVONEL_OPENAI_APPS_CHALLENGE` | OpenAI | Set the portal's token in production and redeploy |
| G-8 | Public docs say no client has connected, and describe the remote as serving "nine read-only tools" while 23 are live | `nextjs/lib/docs-content.ts:1367`, `:1391` and the "no real client has been connected yet" step | Both (reviewers read it) | Update after Section 2 |
| G-9 | Publisher identity, Apps Management Write, non-EU project, paid Claude submitter not confirmed | portal accounts | Both | Founder |
| G-10 | OpenAI does not accept trial or demo plugins and limits commerce. Tavonel needs a paid plan (or trial) to connect; review how refusals and the consent page word this | `nextjs/lib/trial-ai-access.ts`, `nextjs/app/oauth/authorize/page.tsx` | OpenAI risk | Present sign-in to an existing account only; no upgrade link or price in tool or consent text |

### Only if MCP Apps is turned on

| Id | Gap | Where |
|---|---|---|
| G-11 | No `_meta.ui.csp` or `_meta.ui.domain` (only `prefersBorder`). OpenAI requires a domain of yours; Claude expects `<sha256-prefix>.claudemcpcontent.com`, so the value differs by host. Claude then also needs 3–5 PNG screenshots, at least 1000 px wide, with their prompts | `nextjs/lib/remote-mcp-ui.ts` (`staticUiReply`) |

### Not blocking, fix when convenient

| Id | Item | Where |
|---|---|---|
| G-12 | Pick the one review contact address; `/contact` shows `hello@`, `support@`, `security@` | portal |
| G-13 | Server card says `capabilities: {tools}` and `resources: []`; live `initialize` also declares `resources` | `nextjs/public/.well-known/mcp/server-card.json` |
| G-14 | Live `serverInfo.version` is `2026.10.2.1` while the registry says 0.1.5. Two different version schemes | `nextjs/public/developer/tavonel-mcp.mjs` |
| G-15 | #670 (onboarding instructions) is merged, not live | deploy |
| G-16 | Check real responses for ids and timestamps the task does not need, against `/privacy` | `nextjs/app/api/mcp/route.ts` (`SOURCE_FIELDS` and tool outputs) |
| G-17 | Anthropic warns that strict `Origin` checks can reject its requests; this endpoint returns 403 for any foreign `Origin`. Server-side connectors send none; Section 2.2 confirms it | `nextjs/app/api/mcp/route.ts:233-234` |

No gap found in: `docs/MCP_REGISTRY_AUTH.md` (its 0.1.5 statements match npm and the registry), `server.json`,
the registry proof file, the two OAuth metadata routes, the tool annotations and the icons.

## 4. Order of work

1. Decide G-1 and G-4; merge and deploy them with #670.
2. Run Section 2.
3. Update `/docs/mcp` (G-8), build the ZIP (G-5), host the video (G-6).
4. Freeze deploys; re-run Section 0's live checks.
5. Submit Claude, then OpenAI (domain token, G-7). Keep the reviewer account and World alive until both decide.

## 5. Re-check commands (read-only)

```bash
npm view tavonel-mcp dist-tags
curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=com.tavonel&version=latest"
curl -s https://tavonel.com/.well-known/oauth-protected-resource/api/mcp
curl -s https://tavonel.com/.well-known/oauth-authorization-server
curl -s -X POST https://tavonel.com/api/mcp -H "content-type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
cd nextjs && node scripts/mcp-registry/validate-mcp-registry-auth.mjs
pnpm vitest run lib/mcp-registry-auth.test.ts lib/mcp-server-card.test.ts lib/mcp-manifest-alignment.test.ts lib/openai-apps-challenge.test.ts
```

## 6. Sources (read 2026-12-25)

- Claude: <https://claude.com/docs/connectors/building/submission>, <https://claude.com/docs/connectors/building/review-criteria>, <https://claude.com/docs/connectors/building/authentication>, <https://claude.com/docs/directory/publish>, <https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy>
- OpenAI: <https://developers.openai.com/plugins/deploy/submission>, <https://developers.openai.com/plugins/plugin-guidelines>, <https://developers.openai.com/plugins/deploy/submission-errors>, <https://developers.openai.com/plugins/build/auth>, <https://developers.openai.com/plugins/build/chatgpt-ui>
- Cursor (forum, not official docs): <https://forum.cursor.com/t/oauth-redirect-uri-changed-from-cursor-to-http-localhost-for-streamable-http-mcp/165019>, <https://forum.cursor.com/t/cursor-mcp-dcr-still-omits-application-type-and-uses-a-non-rfc-8252-compliant-private-redirect-uri-3-14-27/167608>
