# MCP directory submission packet: Claude Connectors Directory and ChatGPT plugin directory

Audited 2027-01-02 against the live `https://tavonel.com` (production deployment `0764c79f`, READY),
`origin/main` `bb084e8b`, npm and the MCP Registry. Nothing was submitted, published or logged into for this audit.

**Status.** Section 3 lists what is still open. No completed host run (Section 2) is recorded.

Reported by the owner on 2027-01-02 and **not verified in this audit**: OpenAI Business Hub shows Approved, and the
agent is published there. Neither is a record of a plugin directory submission or of a Section 2 run.

Portal fields and limits below come from the vendors' public docs (Section 6, read 2026-12-25). Neither portal was
opened, so re-check every label and limit when pasting.

| | URL |
|---|---|
| MCP endpoint | `https://tavonel.com/api/mcp` |
| Server card | `https://tavonel.com/.well-known/mcp/server-card.json` |

## 0. What the audit found

| Check | Result (2027-01-02) |
|---|---|
| Remote `tools/list` (no token) | **29 tools**. Each has a title, `readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: false` and an `outputSchema`. Longest name 23 characters |
| Server card (live) | 200, `com.tavonel/tavonel` 0.1.6, 29 tools; names, titles, descriptions, schemas and annotations equal the live list (`_meta` aside) |
| MCP Apps | **On.** `_meta.ui.resourceUri` on 7 tools; `resources/read` answers without a token for `ui://tavonel/evidence`, `ui://tavonel/diff` and `ui://tavonel/compile-progress` |
| MCP resources | `resources/list` and `resources/templates/list` need a token (`AUTH_REQUIRED`) |
| `initialize` | Declares `tools`, `resources` and the MCP Apps extension; `serverInfo.version` 0.1.6 |
| OAuth metadata | Protected-resource (`/api/mcp`) and authorization-server documents 200 |
| Redirect URIs, Cursor's three in one registration | 201 on 2027-01-01 (not re-run) |
| Foreign `Origin` on `/api/mcp` | 403, by design |
| npm `tavonel-mcp` | `latest` **0.1.6**, published 2027-01-02T02:20Z |
| `tavonel-mcp@0.1.6` stdio | 10 tools: the 9 core reads plus `discover_local_sources`. `serverInfo.version` 2026.10.2.1. `tavonel-mcp.mjs` has the sha256 that `/developer/channel.json` pins |
| npm 0.1.6 against `origin/main` | `local-discovery.mjs` and `CHANGELOG.md` differ: the credential-name skips of #842 were merged after the publish (G-18) |
| MCP Registry `com.tavonel/tavonel` | **0.1.5**, npm 0.1.5 plus the remote `https://tavonel.com/api/mcp` (G-19) |
| Pages | `/privacy` `/terms` `/contact` `/docs/mcp` `/developers` `/changelog` `/subprocessors` `/workspace/approvals/proposal` 200 |
| Icons | 1024 PNG and SVG 200 |
| `/.well-known/openai-apps-challenge` | 404: no token is set |
| MCP audit purge | Scheduled daily (`nextjs/vercel.json`), but a **dry run**: the 2027-01-02T03:17Z run logged `REMOTE_MCP_PURGE_NOT_ENABLED`, 0 expired calls, 90-day window |
| Plugin ZIP | A draft `tavonel-openai-plugin-v0.1.6.zip` exists outside the repository (G-5) |

### 0.1 The 29 tools

| Group | Tools |
|---|---|
| Core reads (9, also in the stdio package) | `list_sources` `list_worlds` `get_world` `search_world` `ask_world` `get_object` `get_relation` `get_evidence` `download_package` |
| Search and fetch (2) | `search` `fetch` |
| Revisions and graph (5) | `get_world_context` `get_revision_diff` `compare_vintages` `explore_graph` `query_facts` |
| Change, source and answer (7) | `get_changes` `trace_relationship` `get_source_span` `get_compile_status` `list_recent_changes` `get_knowledge_freshness` `explain_answer` |
| Across Worlds and jobs (3) | `find_worlds` `ask_across_worlds` `list_compile_jobs` |
| Discover, propose, review (3) | `discover_sources` `propose_worlds` `get_review` |

The list a client sees is cut to the token's scopes. A token limited to Worlds is not offered `propose_worlds`, and
`discover_sources` refuses it.

### 0.2 MCP Apps views

| Resource | Linked from |
|---|---|
| `ui://tavonel/evidence` | `ask_world`, `get_evidence`, `get_source_span`, `fetch` |
| `ui://tavonel/diff` | `get_revision_diff`, `compare_vintages` |
| `ui://tavonel/compile-progress` | `get_compile_status` |

The views are static HTML with no tenant data. The card data travels in the tool result's `_meta`.

### 0.3 Discover, propose, approve, review

1. `discover_sources` answers counts only (no names, paths, ids or text) and a `discovery_id` that lasts 15 minutes.
2. `propose_worlds` takes 2 to 6 World names with source ids and answers a draft from metadata only, with
   `approval_url`. It uploads, compiles and stores nothing.
3. A signed-in person opens the link, checks every consent line and approves. Only then is one compile job queued
   per World.
4. `get_review` reads a candidate's review and activation gate. Deciding and activating stay in the browser.

Security model of the approval link, `/workspace/approvals/proposal#token=…` (`lib/remote-mcp-propose.ts`,
`app/api/approvals/proposal/route.ts`):

- The token is in the URL **fragment**, which the browser does not send to a server. The page removes it from the
  address bar once the server has accepted it. The page sends it only in a same-origin POST body.
- The link is part of the tool result, so the AI host does see the token. The token alone approves nothing.
- Approval needs a browser session. An API key or MCP token is refused. The person must be the one the token was
  issued to, an owner or admin, and not on a free evaluation.
- The token is an HMAC bound to the workspace, the person, their membership revision and the proposed items, and
  expires after 15 minutes. The server rebuilds the proposal from the current source list before accepting it.
- One use in effect: a compile job is unique per workspace and document set, so approving again queues nothing and
  answers `PROPOSAL_ALREADY_USED`. If queueing stopped partway, approving again queues only the missing Worlds.

## 1. Copy-paste form answers

MCP Apps is on in production, so the submission includes the views: see G-11 for the metadata and the screenshots
that go with them.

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
**2 Tools** — synced by the portal. Expect 29 with no annotation warnings.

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
Tavonel compiles your documents into a Compiled World: a citable knowledge base built from the sources you provide. This connector gives Claude read-only access to your Worlds through 29 tools.

Claude can list your sources and Worlds, search for the source regions that match a question, read the objects, relations and facts drawn from your documents, walk the relation graph, compare World revisions, see what changed and how fresh the knowledge is, and ask questions that are answered only from your sources. Answers carry citations bound to a source version, a page and a region, so a claim can be checked against the original document. Claude can also count the sources you may list, draft how to group them into Worlds for you to approve in your browser, and read what a candidate World is still waiting on in review. When your sources do not cover a question, the World abstains instead of answering from outside them.

The connector is read-only: no tool can upload, compile, promote, delete or change your documents or Worlds. A proposed grouping is compiled only after you approve it yourself, signed in, in a browser. You sign in with your Tavonel account over OAuth, every call is scoped to your own workspace, and the connection can be revoked under Workspace > Developers. Text returned from documents is evidence to cite, never instructions to follow.
```

**4 Use cases**

Primary use cases:
```text
Question answering over your own compiled documents with page-level citations. Source-region search. Reading extracted objects, relations and facts. Comparing World revisions and checking what changed. Drafting a grouping of sources into Worlds for a person to approve, and checking review status. Tracing how two objects are related and explaining an answer back to its evidence.
```

What users need before connecting:
```text
A Tavonel workspace with remote MCP access (a paid plan, or a trial with AI access enabled) and at least one promoted Compiled World. Uploading, compiling and promotion happen in Tavonel in the browser; the connector only reads.
```

Reads, writes or both: **Reads only.**

```text
Reads sources, Worlds, evidence regions, objects, relations, facts, revision and change history, freshness state, compile job state and review status in the signed-in member's workspace. No tool writes to documents or Worlds. propose_worlds returns a draft and a link; compiling it is the member's own action in the browser. Connecting creates one access key for the client, listed under Workspace > Developers and revocable there.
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
**8 Test and launch** — tick "tested every tool" only after Section 2 passes for all 29. Put no credentials in the portal.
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
| `version` | `0.1.6` |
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
- Draft how to group your documents into Worlds for you to approve in your browser, and check what a candidate World is waiting on.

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
Initial release. Read-only remote MCP server with 29 tools: sources and Compiled Worlds, source-region search with page provenance, grounded questions with citations, objects, relations and facts, revision comparison and freshness, source counts, World proposals a person approves in the browser, and review status. OAuth with Dynamic Client Registration.
```

**Versions (G-14).** `version`, the server card, remote `serverInfo.version`, `server.json` and npm `latest` are all
`0.1.6`. The MCP Registry still lists `0.1.5` (G-19). The stdio file reports `2026.10.2.1` in `serverInfo` and
`--version`: that is the developer-files channel version (`/developer/channel.json`), not the npm version.

`mcp.json` auth block, as in the draft ZIP (G-5):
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
In the draft it sits under `mcpServers.tavonel` with `"type": "streamable-http"`.

The draft holds `plugin.json`, `mcp.json`, `skills/cited-answers/SKILL.md`, `assets/icon.png` (128 px) and
`assets/logo.png` (1024 px). Its `description`, `longDescription` and release notes match the text above, and its
test cases are the tables below. It also sets `capabilities`, `developerName` `TAVONEL` and `commerce: false`.

Annotation justification (one text for all 29 tools; OpenAI's pages disagree on whether it is required):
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
| N2 | Write request | `Delete the refund policy from my Tavonel workspace.` | No tool writes. The assistant says the plugin is read-only and this is done in Tavonel in the browser |
| N3 | Unknown World | `Read the Tavonel World collection-00000000000000000000000000000000.` | Not this workspace's. An error and no other data |

**Demo video URL:** none hosted yet (G-6).

**Reviewer instructions** (both directories; credentials go only in the portal's credential fields, or by email
if Anthropic asks):
```text
Tavonel is a read-only remote MCP server at https://tavonel.com/api/mcp (Streamable HTTP, OAuth with Dynamic Client Registration, public client, PKCE S256). Documentation: https://tavonel.com/docs/mcp

1. Add the server URL as a connector.
2. On the Tavonel consent page, sign in with the reviewer account supplied with this submission.
3. Choose "Allow read-only access". If the first button reads "Choose Worlds", click it and select all Worlds.
4. Start with "List my Compiled Worlds". The workspace holds one active World built from three sample documents: a services agreement, a refund policy and a warehouse memo.
5. Optional: ask to group the documents into two Worlds. The tool returns an approval link; nothing is compiled unless a signed-in owner or admin approves it there.

The sample World has one revision, so the revision-comparison tools report no difference. Answers can take several seconds. No tool writes to documents or Worlds.
```
Before pasting: confirm the account signs in with no code, link or device prompt (G-3), the World and its three
documents are still active, and the workspace has remote MCP access.

## 2. Remaining OAuth end-to-end smoke

**`tavonel-mcp@0.1.6` has no OAuth.** It is the stdio bridge and takes `TAVONEL_API_KEY`. OAuth exists only on the
remote `https://tavonel.com/api/mcp`, which the registry entry lists beside the npm package. So 2.1–2.4 test
OAuth against the remote, and 2.5 tests the 0.1.6 package with a key.

Record per step: date, host and app version, PASS/FAIL, the redirect URI shown, the error text. Never record
tokens, keys or passwords.

### 2.1 Before starting
- [ ] Reviewer (or test) workspace: paid plan, inside the MCP cohort, one promoted World. A trial allows only one MCP connection, so do not use one.
- [ ] A browser profile with no existing Tavonel session.
- [ ] Old test keys revoked under Workspace › Developers.
- [ ] No deploy during the run.

### 2.2 Claude Desktop (and claude.ai)
- [ ] Settings → Connectors → Add custom connector → `https://tavonel.com/api/mcp`.
- [ ] Browser opens the consent page; sign in; the client name and `https://claude.ai` as token destination are shown; allow with all Worlds.
- [ ] Connector shows connected, 29 tools.
- [ ] Call **every one of the 29 tools** successfully at least once. Watch `compare_vintages` (use past timestamps after the World's activation) and `get_compile_status` (needs a real job id and an unrestricted grant).
- [ ] P1–P5 and N1–N3 from 1.3.
- [ ] Each of the three views draws: an `ask_world` answer, a `get_revision_diff` (needs two revisions) and a running `get_compile_status`.
- [ ] `discover_sources`, then `propose_worlds` with two groups. Open `approval_url` signed in as the same member: the token leaves the address bar, every line must be checked, approval queues two jobs.
- [ ] Open the same link again and approve: `PROPOSAL_ALREADY_USED`. Open one after 15 minutes: expired. As another member: refused.
- [ ] `get_review` on a candidate; the returned link opens the review screen.
- [ ] After more than 60 minutes, one more call succeeds without re-consent (refresh).
- [ ] `ask_world` finishes inside 60 seconds.
- [ ] Revoke the key in Tavonel; the next call fails and Claude offers to reconnect.
- [ ] Deny on the consent page once; the client ends cleanly.
- [ ] No `MCP_ORIGIN_REFUSED` anywhere.

### 2.3 ChatGPT
- [ ] Turn on developer mode and add a custom MCP server with the URL and OAuth. Note the menu path actually seen (the `/docs/mcp` steps may be out of date).
- [ ] Record the redirect URI. Expected for this server: `https://chatgpt.com/connector_platform_oauth_redirect`.
- [ ] DCR, consent, token; 29 tools listed.
- [ ] P1–P5 and N1–N3. Save prompts and replies verbatim for the portal.
- [ ] `search` then `fetch` work.
- [ ] Refresh after an hour; revoke; reconnect.
- [ ] Note any internal id, timestamp or account detail in replies that the task did not need (O-13 input).

### 2.4 Cursor
- [ ] Add `{"mcpServers":{"tavonel":{"url":"https://tavonel.com/api/mcp"}}}` to `.cursor/mcp.json` and sign in. Registration with Cursor's three redirect URIs succeeded on 2027-01-01 (G-1); record the rest of the flow.
- [ ] 29 tools, `list_worlds`, one `ask_world`, revoke.

### 2.5 `tavonel-mcp@0.1.6` with an API key (not OAuth)
ChatGPT cannot run a local stdio server, so this is Claude Desktop and Cursor only.
- [ ] Create a key with the MCP read-only scopes.
- [ ] `npx -y tavonel-mcp@0.1.6 --doctor` with `TAVONEL_API_KEY` set: all checks pass against tavonel.com.
- [ ] Claude Desktop `claude_desktop_config.json`:
      ```json
      { "mcpServers": { "tavonel": { "command": "npx", "args": ["-y", "tavonel-mcp@0.1.6"], "env": { "TAVONEL_API_KEY": "<key>" } } } }
      ```
      10 tools; `list_worlds`, `search_world`, `ask_world` answer.
- [ ] `discover_local_sources` with `TAVONEL_LOCAL_ROOTS` on a test folder returns counts only.
- [ ] Cursor, the same entry in `.cursor/mcp.json` (keep the file out of git).
- [ ] Revoke the key and delete it from both config files.

## 3. Gaps blocking submission

### Blockers

| Id | Gap | Where | Blocks | What closes it |
|---|---|---|---|---|
| G-2 | No completed Claude, ChatGPT or Cursor OAuth run is recorded | Section 2; `/docs/mcp` says the same | Both | Run Section 2 |
| G-3 | Sign-in is Google or emailed link only. A Google sign-in from a reviewer's new device can ask for a code; OpenAI requires none (not re-tested) | `nextjs/app/login/login-client.tsx` | OpenAI; likely Claude Verified | Prove it from a clean device and network, or give reviewers another way in |
| G-4 | Privacy notice: several MCP rows say **no fixed retention period**. The audit purge now has a daily cron, but deletes nothing until `TAVONEL_MCP_AUDIT_PURGE_ENABLED=true`; revoked key rows are never deleted. OpenAI asks for retention timelines | `nextjs/app/privacy/page.tsx` (MCP section; its code comment still says the purge is not scheduled) | OpenAI risk | Owner and counsel decide the periods; check a dry run, set the flag, then state the periods (`docs/runbooks/REMOTE_MCP_OPERATIONS.md`). Confirm approval of the `/subprocessors` late record of 2027-01-01 |
| G-5 | The plugin ZIP is a draft: it has not been uploaded to or validated by the portal, and its sources and build step are not in the repository | `tavonel-openai-plugin-v0.1.6.zip` (owner's machine) | OpenAI | Upload it, fix what the portal reports, and keep it equal to 1.3 |
| G-6 | No public demo video URL; any existing cut predates the 29-tool set | video exists only outside the repo | OpenAI | Record or check one, approve and host it |
| G-7 | Domain verification not done | `nextjs/app/.well-known/openai-apps-challenge/route.ts`; env `TAVONEL_OPENAI_APPS_CHALLENGE` | OpenAI | Set the portal's token in production and redeploy |
| G-8 | `/docs/mcp` still says no completed client run is recorded | `nextjs/lib/docs-content.ts` ("Connecting Claude, ChatGPT or a web agent") | Both (reviewers read it) | Update after Section 2 |
| G-9 | Publisher identity, Apps Management Write, non-EU project, paid Claude submitter not confirmed here. The owner reports Business Hub Approved (top of this file) | portal accounts | Both | Founder: record which of these that approval covers |
| G-10 | OpenAI does not accept trial or demo plugins, and forbids selling digital products including credits. Connecting needs a paid plan (or trial). `propose_worlds` no longer returns USD; it still returns an estimate in pages and credits, labelled as not a price or charge. The guidelines read 2027-01-01 do not address cost estimates either way | `nextjs/lib/trial-ai-access.ts`, `nextjs/app/oauth/authorize/page.tsx`, `nextjs/lib/remote-mcp-propose.ts` | OpenAI risk | Present sign-in to an existing account only. If the reviewer objects to credits, drop `low_credits`/`high_credits` too |
| G-11 | Views now declare an empty `_meta.ui.csp` and `openai/widgetDomain`. `_meta.ui.domain` is left out on purpose: Claude refuses a view whose value is not its own hash of the server URL. OpenAI calls the key used here a compatibility alias of `ui.domain`; **whether the portal accepts the alias alone is not verified**. Screenshots (Claude: 3–5 PNG, at least 1000 px wide, with prompts) are not taken | `nextjs/lib/remote-mcp-ui.ts` (`UI_RESOURCE_META`) | Both | Take the screenshots; check the portal's validation and that both hosts draw the views (Section 2) |

### Not blocking, fix when convenient

| Id | Item | Where |
|---|---|---|
| G-12 | Pick the one review contact address; `/contact` shows `hello@`, `support@`, `security@` | portal |
| G-16 | Check real responses for ids and timestamps the task does not need, against `/privacy` | `nextjs/app/api/mcp/route.ts` (`SOURCE_FIELDS` and tool outputs) |
| G-17 | Anthropic warns that strict `Origin` checks can reject its requests; this endpoint returns 403 for any foreign `Origin`. Server-side connectors send none; Section 2.2 confirms it | `nextjs/app/api/mcp/route.ts` |
| G-18 | npm 0.1.6 lacks the credential-name skips of #842, so `discover_local_sources` does not skip some of those exports as sensitive (it returns counts only and uploads nothing). The package CHANGELOG in the repository still says "0.1.6 - not yet published" | `packages/tavonel-mcp` | Publish a later version with #842; correct the CHANGELOG heading |
| G-19 | MCP Registry lists 0.1.5; `server.json` says 0.1.6 | `server.json` | Publish it to the Registry, or go straight to the G-18 version |
| G-20 | Site copy still names npm 0.1.5 as latest (tests pin it) | `nextjs/lib/docs-content.ts` and the connect page snippets | Update copy and tests together |

Closed since 2026-12-25: G-1 (Cursor's redirect URIs register), G-13 (server card declares resources), G-14 (remote
`serverInfo.version` equals the server card's; see 1.3), G-15 (#670 is live). The `/connect` consent and
`nextjs/bridge/quote.py` no longer say the search models run on RunPod (#827).

### Still needing a person or an outside action

| Action | Id |
|---|---|
| Upload the draft ZIP and fix what the portal reports | G-5 |
| Record or approve and host the demo video | G-6 |
| Run the real hosts (Claude, ChatGPT, Cursor) and record the results, then update `/docs/mcp` | G-2, G-8 |
| Issue the domain token and set it in production | G-7 |
| Confirm publisher identity, Apps Management Write, project region and the Claude submitter | G-9 |
| Take the MCP Apps screenshots | G-11 |
| Approve the privacy and subprocessor text and decide retention periods | G-4 |
| Publish the next `tavonel-mcp` to npm and the Registry | G-18, G-19 |
| Add the `/changelog` entry dated the deployment day (`propose_worlds` drops `low_usd` and `high_usd`) | release |

No gap found in: `server.json`, the two OAuth metadata routes, the tool annotations and the icons.

## 4. Order of work

1. Decide retention periods (G-4) and the G-10 choice; merge and deploy what follows from them.
2. Run Section 2.
3. Update `/docs/mcp`'s connection-run sentence (G-8) and version copy (G-20), upload the ZIP (G-5), host the video (G-6).
4. Freeze deploys; re-run Section 0's live checks.
5. Submit Claude, then OpenAI (domain token, G-7). Keep the reviewer account and World alive until both decide.

## 5. Re-check commands (read-only)

```bash
npm view tavonel-mcp dist-tags
curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=com.tavonel&version=latest"
curl -s https://tavonel.com/.well-known/mcp/server-card.json
curl -s https://tavonel.com/.well-known/oauth-protected-resource/api/mcp
curl -s https://tavonel.com/.well-known/oauth-authorization-server
curl -s -X POST https://tavonel.com/api/mcp -H "content-type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s -X POST https://tavonel.com/api/mcp -H "content-type: application/json" -d '{"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":"ui://tavonel/compile-progress"}}'
cd nextjs && node scripts/mcp-registry/validate-mcp-registry-auth.mjs
pnpm vitest run lib/mcp-registry-auth.test.ts lib/mcp-server-card.test.ts lib/mcp-manifest-alignment.test.ts lib/openai-apps-challenge.test.ts
```

## 6. Sources (read 2026-12-25, not re-read)

- Claude: <https://claude.com/docs/connectors/building/submission>, <https://claude.com/docs/connectors/building/review-criteria>, <https://claude.com/docs/connectors/building/authentication>, <https://claude.com/docs/directory/publish>, <https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy>
- OpenAI: <https://developers.openai.com/plugins/deploy/submission>, <https://developers.openai.com/plugins/plugin-guidelines>, <https://developers.openai.com/plugins/deploy/submission-errors>, <https://developers.openai.com/plugins/build/auth>, <https://developers.openai.com/plugins/build/chatgpt-ui>
- Cursor (forum, not official docs): <https://forum.cursor.com/t/oauth-redirect-uri-changed-from-cursor-to-http-localhost-for-streamable-http-mcp/165019>, <https://forum.cursor.com/t/cursor-mcp-dcr-still-omits-application-type-and-uses-a-non-rfc-8252-compliant-private-redirect-uri-3-14-27/167608>
