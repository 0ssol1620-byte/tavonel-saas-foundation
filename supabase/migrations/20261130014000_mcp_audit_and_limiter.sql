-- WO-MCP-3H: the remote MCP's durable audit store and durable rate limiter.
--
-- DRAFT. Not applied by its author; the lead dispatches the hosted DB rehearsal (supabase/tests/mcp_audit_and_limiter.sql is
-- the proof) before this reaches any project.
--
-- Numbering. db-rehearsal.yml applies supabase/migrations in filename order and stages the native World files with
-- `date -u` versions strictly after the head, so a new file needs a 14-digit version above the current head
-- (20261130011100, router shadow candidate policies) and not in the future. The work order asked for numbers after
-- 20261130013000; this file is 20261130014000. The lead renumbers at merge; whichever lands second keeps the later stamp.
--
-- Until now the remote MCP's audit was one console line per call (lib/remote-mcp.ts `recordRemoteMcpAudit`) and its only
-- limiter lived in process memory (lib/remote-mcp-cimd.ts, per instance). Three tables and five functions, all new:
--
--   foundation_mcp_audit_events  one row per authenticated /api/mcp call: request id, workspace key, a 12-hex workspace ref
--                                (the one the log line carries), JSON-RPC method, the tool's name from the closed tables,
--                                HTTP status, the outcome from the closed set, the constant code. It never holds a token,
--                                an argument, a query, a document or a result: every text column is a closed set or a
--                                pattern that cannot carry free text, and there is no jsonb column to put one in.
--   foundation_mcp_audit_rollup  the same fields, counted per five minutes, for a call that never had a verified workspace
--                                (unauthenticated, bad token, foreign origin, malformed request). An anonymous caller can
--                                send as many of those as it likes, so they are counted, never stored one by one.
--   foundation_mcp_rate_windows  fixed-window counters keyed by an opaque hash (the caller hashes a workspace or a client
--                                address; the database never sees either), shared by every instance.
--
-- Functions (security definer, search_path empty, executable by service_role only; the tables hold no privilege for any
-- API role, as foundation_router_shadow_traces does):
--   record_mcp_audit_event, consume_mcp_rate_limit, purge_mcp_operational_rows (retention floor 30 days),
--   delete_mcp_audit_for_workspace (the workspace-deletion hook), summarize_mcp_audit (what the alert evaluator reads).
--
-- Expand-only: nothing existing is touched, no CHECK of another table is widened (so there is no second-replay hazard: the
-- CI second pass replays only the files it names, and every statement here is create-if-not-exists or create-or-replace
-- anyway), no function is redefined (so no predecessor comment applies). Code that does not know these objects never
-- calls them; both flags (TAVONEL_REMOTE_MCP_AUDIT_TABLE, TAVONEL_MCP_DURABLE_LIMITER) are off by default.
-- Rollback: supabase/drafts/rollback-20261130014000-mcp-audit-and-limiter.sql (refuses while an audit event row exists).
begin;

create table if not exists public.foundation_mcp_audit_events (
  event_id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  request_id uuid not null unique,
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  workspace_ref text not null check (workspace_ref ~ '^[0-9a-f]{12}$'),
  method text not null check (method ~ '^[a-z/]{1,40}$'),
  tool text check (tool is null or tool ~ '^[a-z_]{1,64}$'),
  status integer not null check (status between 100 and 599),
  outcome text not null check (outcome in (
    'ok', 'tool_error', 'unauthenticated', 'token_expired', 'token_invalid', 'forbidden_scope', 'forbidden_cohort',
    'origin_refused', 'not_found', 'rate_limited', 'invalid_request', 'too_large', 'upstream_error', 'not_configured'
  )),
  code text check (code is null or code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  upstream_status integer check (upstream_status is null or upstream_status between 100 and 599)
);
create index if not exists foundation_mcp_audit_events_workspace_idx on public.foundation_mcp_audit_events (workspace_key, created_at desc);
create index if not exists foundation_mcp_audit_events_created_idx on public.foundation_mcp_audit_events (created_at);

create table if not exists public.foundation_mcp_audit_rollup (
  bucket_start timestamptz not null,
  method text not null check (method ~ '^[a-z/]{1,40}$'),
  tool text not null check (tool = '' or tool ~ '^[a-z_]{1,64}$'),
  outcome text not null check (outcome in (
    'ok', 'tool_error', 'unauthenticated', 'token_expired', 'token_invalid', 'forbidden_scope', 'forbidden_cohort',
    'origin_refused', 'not_found', 'rate_limited', 'invalid_request', 'too_large', 'upstream_error', 'not_configured'
  )),
  code text not null check (code = '' or code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  calls bigint not null check (calls > 0),
  primary key (bucket_start, method, tool, outcome, code)
);

create table if not exists public.foundation_mcp_rate_windows (
  bucket text not null check (bucket ~ '^[0-9a-f]{32}$'),
  window_start timestamptz not null,
  hits integer not null check (hits > 0),
  primary key (bucket, window_start)
);
create index if not exists foundation_mcp_rate_windows_start_idx on public.foundation_mcp_rate_windows (window_start);

alter table public.foundation_mcp_audit_events enable row level security;
alter table public.foundation_mcp_audit_rollup enable row level security;
alter table public.foundation_mcp_rate_windows enable row level security;
revoke all on public.foundation_mcp_audit_events from public, anon, authenticated, service_role;
revoke all on public.foundation_mcp_audit_rollup from public, anon, authenticated, service_role;
revoke all on public.foundation_mcp_rate_windows from public, anon, authenticated, service_role;

-- One audit write. A null workspace key is a call with no verified workspace: it is counted, not stored.
create or replace function public.record_mcp_audit_event(
  p_request_id uuid, p_workspace_key text, p_workspace_ref text, p_method text, p_tool text, p_status integer,
  p_outcome text, p_code text, p_upstream_status integer
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_workspace_key is null then
    insert into public.foundation_mcp_audit_rollup as r (bucket_start, method, tool, outcome, code, calls)
    values (pg_catalog.to_timestamp(pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.now()) / 300) * 300), p_method, coalesce(p_tool, ''), p_outcome, coalesce(p_code, ''), 1)
    on conflict (bucket_start, method, tool, outcome, code) do update set calls = r.calls + 1;
  else
    insert into public.foundation_mcp_audit_events (request_id, workspace_key, workspace_ref, method, tool, status, outcome, code, upstream_status)
    values (p_request_id, p_workspace_key, p_workspace_ref, p_method, p_tool, p_status, p_outcome, p_code, p_upstream_status)
    on conflict (request_id) do nothing;
  end if;
end;
$$;

-- One limiter hit. The bucket is an opaque 32-hex hash made by the caller; the window is fixed and aligned to the epoch.
create or replace function public.consume_mcp_rate_limit(p_bucket text, p_window_seconds integer, p_limit integer)
returns table (allowed boolean, used integer, retry_after_seconds integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start timestamptz;
  v_hits integer;
begin
  if p_bucket is null or p_bucket !~ '^[0-9a-f]{32}$' or p_window_seconds is null or p_window_seconds not between 1 and 3600
     or p_limit is null or p_limit not between 1 and 100000 then
    raise exception 'mcp_rate_limit_request_invalid' using errcode = '22023';
  end if;
  v_start := pg_catalog.to_timestamp(pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.now()) / p_window_seconds) * p_window_seconds);
  insert into public.foundation_mcp_rate_windows as w (bucket, window_start, hits)
  values (p_bucket, v_start, 1)
  on conflict (bucket, window_start) do update set hits = least(w.hits + 1, 2000000000)
  returning w.hits into v_hits;
  -- The first hit of a window is the cheap moment to drop what has expired: a bounded delete, never a scan of the table.
  if v_hits = 1 then
    delete from public.foundation_mcp_rate_windows
     where ctid in (select x.ctid from public.foundation_mcp_rate_windows x where x.window_start < pg_catalog.now() - interval '1 day' limit 200);
  end if;
  return query select
    v_hits <= p_limit,
    v_hits,
    greatest(1, pg_catalog.ceil(pg_catalog.date_part('epoch', v_start + pg_catalog.make_interval(secs => p_window_seconds) - pg_catalog.now()))::integer);
end;
$$;

-- Retention. The audit floor is 30 days: a shorter cutoff is refused rather than clamped, so a typo cannot wipe the ledger.
create or replace function public.purge_mcp_operational_rows(p_audit_before timestamptz, p_rollup_before timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_audit integer;
  v_rollup integer;
  v_windows integer;
begin
  if p_audit_before is null or p_rollup_before is null
     or p_audit_before > pg_catalog.now() - interval '30 days' or p_rollup_before > pg_catalog.now() - interval '30 days' then
    raise exception 'mcp_retention_floor' using errcode = '22023';
  end if;
  delete from public.foundation_mcp_audit_events where created_at < p_audit_before;
  get diagnostics v_audit = row_count;
  delete from public.foundation_mcp_audit_rollup where bucket_start < p_rollup_before;
  get diagnostics v_rollup = row_count;
  delete from public.foundation_mcp_rate_windows where window_start < pg_catalog.now() - interval '1 day';
  get diagnostics v_windows = row_count;
  return pg_catalog.jsonb_build_object('audit', v_audit, 'rollup', v_rollup, 'windows', v_windows);
end;
$$;

-- The workspace-deletion hook: every audit row of one workspace. (The rollup holds no workspace.)
create or replace function public.delete_mcp_audit_for_workspace(p_workspace_key text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'mcp_audit_request_invalid' using errcode = '22023';
  end if;
  delete from public.foundation_mcp_audit_events where workspace_key = p_workspace_key;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

-- What the alert evaluator reads: calls per outcome and tool over a window of at most seven days, events and rollup together.
-- The rollup is in five-minute buckets and only buckets that START inside the window are read, so an anonymous count never exceeds
-- the window (it can miss the up to five minutes before the first whole bucket, never over-count: an alert is late, not false).
create or replace function public.summarize_mcp_audit(p_since timestamptz, p_until timestamptz)
returns table (outcome text, tool text, calls bigint)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_since is null or p_until is null or p_until <= p_since or p_until - p_since > interval '7 days' then
    raise exception 'mcp_audit_request_invalid' using errcode = '22023';
  end if;
  return query
    select s.outcome, s.tool, pg_catalog.sum(s.calls)::bigint
      from (
        select e.outcome, coalesce(e.tool, '') as tool, 1::bigint as calls
          from public.foundation_mcp_audit_events e where e.created_at >= p_since and e.created_at < p_until
        union all
        select r.outcome, r.tool, r.calls
          from public.foundation_mcp_audit_rollup r where r.bucket_start >= p_since and r.bucket_start < p_until
      ) s
     group by s.outcome, s.tool
     order by s.outcome, s.tool;
end;
$$;

revoke all on function public.record_mcp_audit_event(uuid, text, text, text, text, integer, text, text, integer) from public, anon, authenticated;
revoke all on function public.consume_mcp_rate_limit(text, integer, integer) from public, anon, authenticated;
revoke all on function public.purge_mcp_operational_rows(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.delete_mcp_audit_for_workspace(text) from public, anon, authenticated;
revoke all on function public.summarize_mcp_audit(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.record_mcp_audit_event(uuid, text, text, text, text, integer, text, text, integer) to service_role;
grant execute on function public.consume_mcp_rate_limit(text, integer, integer) to service_role;
grant execute on function public.purge_mcp_operational_rows(timestamptz, timestamptz) to service_role;
grant execute on function public.delete_mcp_audit_for_workspace(text) to service_role;
grant execute on function public.summarize_mcp_audit(timestamptz, timestamptz) to service_role;

commit;
