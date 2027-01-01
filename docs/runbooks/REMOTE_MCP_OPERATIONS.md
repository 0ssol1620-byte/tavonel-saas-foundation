# Remote MCP operations

The runbook for `/api/mcp` (the read-only remote MCP endpoint) and its OAuth surface: the flags that shape it, the limits it
enforces, what its audit store holds, and what to do when one of its alerts fires. Rules as code live in
`nextjs/lib/remote-mcp-observability.ts`; limits as code in `nextjs/lib/remote-mcp-limits.ts`. Every number here is an
uncalibrated start value: there is no measured traffic behind it, and none of it is a promise to a customer.

## Flags

Each flag is on only when its value is exactly `true`; unset, empty or any other spelling is off. Turning one on is a
reviewed change recorded in the campaign ledger (flag name, deployment ID, rollback), never a secret value. The rollback of
every flag is the same: unset it and redeploy.

The Default column is what the code does with the variable unset, not what production runs. Observed on tavonel.com on
2027-01-01 from unauthenticated calls: `tools/list` answers 29 tools, including `discover_sources`, `get_review` and
`propose_worlds` (their three flags are on), and the three `ui://tavonel/*` views are readable (`TAVONEL_REMOTE_MCP_UI` is on).

| Flag | Turns on | Default |
|---|---|---|
| `TAVONEL_REMOTE_MCP_DISCOVER` | `discover_sources` (`documents:read`, read-only): counts of the sources the caller may list, and a 15-minute `discovery_id`. Needs `TAVONEL_REMOTE_MCP_SIGNING_SECRET`. Listed in `server-card.json`, `/connect` and `/developers`, so turning it off leaves those naming a tool the endpoint no longer serves. | off |
| `TAVONEL_REMOTE_MCP_STAGE3_TOOLS` | seven more read tools, `snapshot_id` on `search_world`, `_meta` error codes and Retry-After forwarding | off |
| `TAVONEL_REMOTE_MCP_REVIEW_STATUS` | `get_review` (`worlds:read`): one candidate's review and activation gate, read-only, with the link to the review screen. No tool clears a reason or activates. Listed in `server-card.json`, `/connect` and `/developers`, so turning it off leaves those naming a tool the endpoint no longer serves. | off |
| `TAVONEL_REMOTE_MCP_PROPOSE` | `propose_worlds` (`documents:read`, read-only): a metadata-only draft of 2 to 6 Worlds over sources already held, with a 15-minute approval link. Also turns on `POST /api/approvals/proposal` and `/workspace/approvals/proposal`, where a signed-in owner or admin (not a free evaluation) queues one compile per World. Needs `TAVONEL_REMOTE_MCP_SIGNING_SECRET`. No migration: a compile job is unique per document set, so approving twice queues nothing new. Listed in `server-card.json`, `/connect` and `/developers`, so turning it off leaves those naming a tool the endpoint no longer serves. | off |
| `TAVONEL_REMOTE_MCP_RESOURCES` | `resources/list`, `resources/templates/list`, `resources/read` (three resources per World) | off |
| `TAVONEL_REMOTE_MCP_UI` | MCP Apps views `ui://tavonel/evidence`, `ui://tavonel/diff` and `ui://tavonel/compile-progress`: `_meta.ui.resourceUri` on seven tools, card data in result `_meta`, `structuredContent` where a single JSON text had none. The progress view (`get_compile_status`, so also `TAVONEL_REMOTE_MCP_STAGE3_TOOLS`) calls that tool again through the host every 4 s while the job runs, at most 450 times before a manual Refresh; each call is counted, rate limited and audited like any other. The diff card needs `TAVONEL_REMOTE_MCP_STAGE2_TOOLS`. The card adds one evidence-lens read to `ask_world` and `fetch`. Card data holds document text and goes to every client of the deployment, one without MCP Apps included (see below). | off |
| `TAVONEL_REMOTE_MCP_UI_PAGE_IMAGES` | With `TAVONEL_REMOTE_MCP_UI`: the evidence card also carries up to 2 cited pages of `sanitized.pdf` as JPEG data URLs (at most 200 KiB of base64 each) in `_meta`, for every client of the deployment. A whole page holds more than the cited passage. Built under the caller's bearer (`worlds:read`, member and connector source access, World grants) with no public URL; any failure leaves the schematic card. Takes one of the workspace's export slots while rendering, with an 8 s deadline. Confirm the privacy wording covers page images before enabling. | off |
| `TAVONEL_REMOTE_MCP_AUDIT_TABLE` | one durable audit row per call (`foundation_mcp_audit_events`, or the five-minute rollup for a call with no verified workspace) | off |
| `TAVONEL_REMOTE_MCP_TOOL_LIMITS` | the per-tool and per-workspace limits below | off |
| `TAVONEL_MCP_AUDIT_PURGE_ENABLED` | the purge route deletes audit events and rollup counts older than the retention window (otherwise it is an authenticated dry run) | off |
| `TAVONEL_MCP_DURABLE_LIMITER` | the shared database counter, and the limit on client registration and the CIMD fetch | off |
| `TAVONEL_REMOTE_MCP_WORLD_GRANTS` | World-granular grants (WO-MCP-3G): the consent page lets a person pick the Worlds a connection may read, the token endpoint writes a grant row per key, and `/api/mcp` reads that row on every call. A connection that names no World is unchanged. Needs migration `20261206085000`. Flag off refuses limited keys (fail closed), see World grants below. | off |
| `TAVONEL_REMOTE_MCP_CIMD_ENABLED` | client ID metadata documents. Stays off until the durable limiter above is on (or a Vercel Firewall rate rule covers `/api/mcp/oauth/*`) | off |

What the card data may hold (`TAVONEL_REMOTE_MCP_UI`): `get_revision_diff` and `compare_vintages` still answer ids and
field names only in `content` and `structuredContent`, while `_meta["tavonel.com/card"]` also holds up to 8 before/after
passages of at most 600 characters each. The server is stateless, so it cannot tell a client that draws MCP Apps from
one that does not: both receive `_meta`, and keeping it out of the model's context is the host's behaviour, not a
server control. It grants no new read: the passages come from the same `GET /api/v1/world/{id}` reads as the text answer,
under the caller's bearer (`worlds:read`, member source scope, connector source access, World grants).

Order of enabling, each after a preview run of the preflight and the tool-list pin tests: audit table, then the durable
limiter, then tool limits, then stage-3 tools and resources, then CIMD last.

## Limits

Calls per workspace per minute (a fixed window aligned to the epoch). A call over its tool's limit, or over
300 calls of all tools together, is answered HTTP 429 with a JSON-RPC error `RATE_LIMIT` (`error.data.code`) and a
`Retry-After` header in whole seconds. A route's own 429 behind a tool call keeps its wait: the failed tool result carries
it in `_meta["tavonel/error"].retry_after_seconds` and the HTTP response in `Retry-After` (stage-3 flag on).

| Tool or method | Calls per minute |
|---|---|
| `list_sources` | 60 |
| `list_worlds` | 60 |
| `get_world` | 60 |
| `get_object` | 120 |
| `get_relation` | 120 |
| `get_evidence` | 120 |
| `search_world` | 60 |
| `ask_world` | 20 |
| `download_package` | 6 |
| `search` | 60 |
| `fetch` | 120 |
| `get_world_context` | 60 |
| `get_revision_diff` | 20 |
| `compare_vintages` | 20 |
| `explore_graph` | 60 |
| `query_facts` | 60 |
| `get_changes` | 20 |
| `trace_relationship` | 30 |
| `get_source_span` | 120 |
| `get_compile_status` | 60 |
| `list_recent_changes` | 20 |
| `get_knowledge_freshness` | 60 |
| `explain_answer` | 60 |
| `discover_sources` | 30 |
| `propose_worlds` | 20 |
| `resources/read` | 60 |
| `resources/list` | 30 |
| `resources/templates/list` | 30 |

A name outside this table is counted under one shared bucket of 30 a minute. `get_review` is one. The three v2 reads have
their own limits: find_worlds 30, ask_across_worlds 3, list_compile_jobs 30.

Unauthenticated surfaces (durable limiter on), per client address and for all callers together, per minute:

| Surface | Per address | All callers |
|---|---|---|
| Client registration (`/api/mcp/oauth/register`) | 20 | 600 |
| CIMD metadata fetch (a document that is not cached) | 6 | 60 |

The address is the first `X-Forwarded-For` entry the edge set. The bucket is a keyed hash of the surface and the address
(HMAC-SHA256 under a key derived from `TAVONEL_REMOTE_MCP_SIGNING_SECRET` with its own label, no new variable): an address
is a small space, so an unkeyed hash could be reversed by anyone who can read the table; a keyed one cannot. The database
never sees the address. With no forwarded address every caller shares one bucket (stricter, never looser). With no signing
secret the shared store is not used at all.

### When the limiter's store fails

The shared store is asked with a 400 ms timeout, and after one failure it is not asked again for 10 seconds (an in-process
breaker), so a slow or dead store costs a call at most one 400 ms wait per ten seconds. What a failure means differs by surface:

- **Authenticated reads: fall back to the per-instance limiter, with an alarm.** The same limits are counted in this
  process instead (looser across instances, never unlimited) and `remote_mcp_limiter_degraded` is logged. The caller is a
  verified workspace whose own routes already limit it, so a counter outage must not take its reads down.
- **Client registration: fall back to the per-instance limiter, with the same alarm.** Registration did not depend on the
  database before this layer, so it must not become unavailable because a counter is; it stays bounded per instance.
- **The CIMD metadata fetch: fail closed.** It fetches a URL on an anonymous caller's behalf. A store that cannot count
  refuses: HTTP 503, `Retry-After: 30`, and `remote_mcp_limiter_unavailable` is logged.

## Audit store

`foundation_mcp_audit_events` holds, per authenticated call: a request id, the workspace key and its 12-hex reference (the
one the log line carries), the JSON-RPC method, the tool name from the closed tables, the HTTP status, the outcome from the
closed set, the constant code and the worst upstream status. It cannot hold a token, an argument, a query, a document or a
result: the columns are closed sets or patterns, and there is no free-text or JSON column.

A call with no verified workspace (unauthenticated, a bad token, a foreign origin, a malformed request) is counted in
`foundation_mcp_audit_rollup` in five-minute buckets and never stored one by one.

- **Retention window: 90 days** for events and for the rollup (a start value; the owner records the real number).
  `TAVONEL_MCP_AUDIT_RETENTION_DAYS` (not a flag: a whole number from 30 to 3650) changes it; unset is 90, and any other value
  purges nothing and answers `REMOTE_MCP_PURGE_RETENTION_INVALID` (503). The database refuses any cutoff inside 30 days.
  Limiter windows are kept one day, not 90: they are dropped on use and by the same purge.
- **Purging.** `vercel.json` calls `GET /api/internal/remote-mcp/purge` daily at 03:17 UTC with `CRON_SECRET`
  (`FOUNDATION_WORKER_SECRET` also works by hand). **It is a dry run until `TAVONEL_MCP_AUDIT_PURGE_ENABLED` is exactly
  `true`**; `?dryRun=1` forces one after that. Each run logs one `remote_mcp_purge` line, counts only.
  A dry run answers `expiredCalls`: audit calls (event rows plus anonymous counts) older than the cutoff, read through
  `summarize_mcp_audit` back to `countedSince` (26 weeks). It does not count limiter windows, and `null` means the store
  did not answer. Before setting the flag, record the retention window and check one dry run.
- **Deleting a workspace.** `delete_mcp_audit_for_workspace(workspace_key)` removes every event of that workspace (the
  rollup holds no workspace). There is no workspace-deletion flow in the repository yet; the call belongs in step 2 of the
  verified-deletion list in `docs/runbooks/P0_RETENTION_DELETION_RESTORE.md`, where it is written down, and the flow that
  implements that list must call it. The 90-day purge does not replace it.
- **Writes are after the response.** A failed write never fails the call it describes (this surface is read-only, so the
  audit is evidence about reads, not a precondition of them). It writes `remote_mcp_audit_store_failed`, which pages at five
  in fifteen minutes.

## Alerts

Audit counts never exceed a rule's window: per-call events are counted by their time and rollup buckets only when the bucket
starts inside the window. An anonymous count can therefore miss up to the first five minutes of a fifteen-minute window (an
alert is late, never false).

| Rule | Severity | Fires when |
|---|---|---|
| `server_error_ratio` | page | more than 5% of calls in 15 minutes end `upstream_error`, with at least 20 calls |
| `not_configured` | page | any call in 15 minutes answers `not_configured` |
| `limiter_degraded` | page | `remote_mcp_limiter_degraded` in 5 minutes (calls were counted per instance only) |
| `limiter_unavailable` | page | `remote_mcp_limiter_unavailable` in 5 minutes (the CIMD fetch refused callers) |
| `audit_store_failed` | page | five `remote_mcp_audit_store_failed` in 15 minutes |
| `rate_limited_spike` | warn | 100 `rate_limited` calls in 15 minutes |
| `auth_failure_spike` | warn | 300 `unauthenticated`, `token_invalid` or `token_expired` calls in 15 minutes |
| `origin_refused_spike` | warn | 50 `origin_refused` calls in 15 minutes |
| `call_near_timeout` | warn | any `remote_mcp_call_near_timeout` in 15 minutes |
| `dispatch_threw` | warn | three `remote_mcp_dispatch_threw` in 15 minutes |

The objective is 99.5% of calls not ending `upstream_error` over 28 days (`remoteMcpErrorBudget` does the arithmetic).
What is not built: the scheduled job that evaluates these rules and hands a firing one to the operations alert webhook, and a
rendered dashboard from `REMOTE_MCP_DASHBOARD`. Until then an operator runs the panel queries by hand.

## Call timeouts

`/api/mcp` is killed at 60 s, and a killed call writes no SLI line and no audit row. At 50 s the endpoint writes
`{"event":"remote_mcp_call_near_timeout","tool":…,"elapsedMs":…,"limitMs":60000}` for an authenticated `tools/call` or
resource read that is still running (`nextjs/lib/remote-mcp-call-watchdog.ts`). The line holds no argument, result, token
or workspace. A line followed by a `tavonel.remote_mcp_sli.v1` line of the same tool was slow but answered; one with none
was killed. Time is counted from the limiter check, after authentication, so the function's own clock is a little ahead.
A platform timeout with no such line means synchronous work held the event loop, or the time went before the limiter check.

## Server errors

Look at `calls_by_outcome` and `calls_by_tool` for the window. `upstream_error` with one tool is that tool's route; with every
tool it is the endpoint or the database. Check `/api/status`, then the route's own runtime errors. A failing tool result
reads `API_ERROR_5xx` and is `RETRYABLE` in `_meta`. Roll back by unsetting the newest flag.

## Not configured

`not_configured` means `TAVONEL_REMOTE_MCP_SIGNING_SECRET` is missing or short, or the workspace cohort variable is invalid. A
person sets the secret; an agent never reads or prints it. The cohort is `all` alone or one to three exact workspace keys.

## Rate limits

A spike of `rate_limited` is either one client in a loop (look at the workspace reference in the audit line) or a limit set
too low for a real workload. Do not raise a limit to make an alert quiet: record the measurement that justifies the new
number. The route's own 429 (`API_RATE_LIMITED`) is a different limiter and is not counted here.

## Auth failures

A spike of unauthenticated or invalid-token calls is a client with a stale token (a connector that did not refresh) or
someone probing. The 401 carries the RFC 9728 challenge. Revoking a workspace's connections ends its tokens at once.

## Origin refused

`MCP_ORIGIN_REFUSED` is the transport's DNS-rebinding defence: a browser page on another origin posted to the endpoint.
Directory hosts connect server to server and send no `Origin`. A burst is a probe; there is nothing to fix, only to watch.

## Limiter store

Either limiter line means `consume_mcp_rate_limit` could not be reached (the database, its credentials, or the migration is
not applied). Authenticated reads and registration are counted per instance only, and the CIMD fetch is refusing. Check that migration
`20261130014000` is applied and the service credential is present, then the database's own health. Rollback: unset
`TAVONEL_MCP_DURABLE_LIMITER` (the limiter falls back to this process's memory and registration is unlimited again).

## Audit store

`remote_mcp_audit_store_failed` means rows are not being written. Calls still succeed. Same checks as the limiter store; the
rollback is unsetting `TAVONEL_REMOTE_MCP_AUDIT_TABLE`. Dropping the tables is
`supabase/drafts/rollback-20261130014000-mcp-audit-and-limiter.sql`, which refuses while an audit event exists: export the
rows, record the backup in the campaign ledger, delete them, then run it.

## World grants

`TAVONEL_REMOTE_MCP_WORLD_GRANTS` needs migration `20261206085000` applied first (table `foundation_mcp_world_grants`, functions `create_foundation_mcp_world_grant` and
`read_foundation_mcp_world_grant`). Flag on, a key a person limited to Worlds is named `MCP: <client> [Worlds] ~<tag> #<code>` and has one grant row; the route
reads the row on every call (no cache), so a revoke, an end or a narrowing binds the next call. Calls the route refuses: `WORLD_GRANT_UNAVAILABLE` (503, the store did
not answer), `ACCESS_DENIED` (403, the key carries the mark and has no row), `AUTH_INVALID` (401, the grant has ended; the client authorizes again). A World the grant
does not name answers as a World that does not exist. Compile jobs belong to no World and answer `ACCESS_DENIED` to a limited token. `list_sources` (WO-E2E-10) is answered from the granted Worlds' own sources only: the token keeps its stored scopes (no `documents:read`; it needs `worlds:read`), the sources of each granted World's served package are read on every call, the route's list is cut to them, and any source outside the Worlds is simply absent (no count or total of the workspace). If a World's sources cannot be read the call is `WORLD_GRANT_UNAVAILABLE` (503), never a short list.

Rollback. Unsetting the flag, or any spelling that is not exactly `true`, never widens a grant: a key limited to Worlds (its name carries the mark) is refused at
`/api/mcp` with `ACCESS_DENIED` (403) while the flag is off, and a code or refresh token that names Worlds is refused at the token endpoint (`invalid_grant`). Keys that were
never limited are unchanged. Limited connections therefore stop until the flag is on again; to restore service for a person without the flag, they connect again with a request that
names no World, or the operator revokes the limited keys (the revoke-all for remote MCP keys, `app/api/internal/remote-mcp/revoke-all`) so clients re-authorize.
Dropping the objects is `supabase/drafts/rollback-20261206085000-mcp-world-grants.sql`, which refuses while any grant row exists: export the rows, record the backup in
the campaign ledger, delete them, then run it.
