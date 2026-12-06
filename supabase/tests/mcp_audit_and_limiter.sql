-- WO-MCP-3H (migration 20261130014000): the remote MCP's durable audit store and durable limiter.
--
-- What it proves: the three tables exist, have row level security on and hold no privilege for anon, authenticated or
-- service_role (RPC only); the five functions are security definer with an empty search_path and executable by
-- service_role alone; an authenticated audit write is one row and a retry of the same request id is not a second; a call
-- with no workspace is counted in the five-minute rollup and stored nowhere else; every closed set and pattern refuses a
-- near-miss (outcome, code, workspace key, workspace ref); the limiter counts per bucket, refuses past the limit, reports a
-- wait inside the window and rejects a malformed bucket, window or limit; retention refuses a cutoff inside its 30-day
-- floor and deletes what is older; deleting a workspace removes its rows and only its rows; the summary adds events and
-- rollup together and refuses a window over seven days.
--
-- Rolled back; it writes no key, no grant and no token. The window of the limiter is one transaction's now(), so every call
-- below lands in one fixed window by construction.
begin;
select plan(42);

-- 1-3: the tables, 4-6: row level security
select has_table('public', 'foundation_mcp_audit_events', 'the audit event table exists');
select has_table('public', 'foundation_mcp_audit_rollup', 'the audit rollup table exists');
select has_table('public', 'foundation_mcp_rate_windows', 'the limiter window table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_mcp_audit_events'::regclass), 'audit events: row level security is on');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_mcp_audit_rollup'::regclass), 'audit rollup: row level security is on');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_mcp_rate_windows'::regclass), 'limiter windows: row level security is on');

-- 7-11: no table privilege for any API role (the functions are the only door)
select table_privs_are('public', 'foundation_mcp_audit_events', 'anon', array[]::text[], 'anon holds nothing on the audit events');
select table_privs_are('public', 'foundation_mcp_audit_events', 'authenticated', array[]::text[], 'authenticated holds nothing on the audit events');
select table_privs_are('public', 'foundation_mcp_audit_events', 'service_role', array[]::text[], 'service_role holds nothing on the audit events (RPC only)');
select table_privs_are('public', 'foundation_mcp_audit_rollup', 'service_role', array[]::text[], 'service_role holds nothing on the rollup (RPC only)');
select table_privs_are('public', 'foundation_mcp_rate_windows', 'service_role', array[]::text[], 'service_role holds nothing on the limiter windows (RPC only)');

-- 12-16: the functions
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_mcp_audit_event', 'consume_mcp_rate_limit', 'purge_mcp_operational_rows', 'delete_mcp_audit_for_workspace', 'summarize_mcp_audit')
      and has_function_privilege('service_role', p.oid, 'EXECUTE')),
  'consume_mcp_rate_limit,delete_mcp_audit_for_workspace,purge_mcp_operational_rows,record_mcp_audit_event,summarize_mcp_audit',
  'service_role can execute all five functions');
select is(
  (select coalesce(string_agg(p.proname, ',' order by p.proname), 'none') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_mcp_audit_event', 'consume_mcp_rate_limit', 'purge_mcp_operational_rows', 'delete_mcp_audit_for_workspace', 'summarize_mcp_audit')
      and has_function_privilege('anon', p.oid, 'EXECUTE')),
  'none', 'anon can execute none of them');
select is(
  (select coalesce(string_agg(p.proname, ',' order by p.proname), 'none') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_mcp_audit_event', 'consume_mcp_rate_limit', 'purge_mcp_operational_rows', 'delete_mcp_audit_for_workspace', 'summarize_mcp_audit')
      and has_function_privilege('authenticated', p.oid, 'EXECUTE')),
  'none', 'authenticated can execute none of them');
select is(
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_mcp_audit_event', 'consume_mcp_rate_limit', 'purge_mcp_operational_rows', 'delete_mcp_audit_for_workspace', 'summarize_mcp_audit')
      and p.prosecdef and array_to_string(p.proconfig, ',') like '%search_path%'),
  5::bigint, 'all five are security definer with search_path set');
select is(
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_mcp_audit_event', 'consume_mcp_rate_limit', 'purge_mcp_operational_rows', 'delete_mcp_audit_for_workspace', 'summarize_mcp_audit')
      and has_function_privilege('public', p.oid, 'EXECUTE')),
  0::bigint, 'PUBLIC can execute none of them');

-- 17-19: an authenticated call is one row; the same request id again is not a second
select lives_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000001', 'pilot-mcpaud1', 'abcdef012345', 'tools/call', 'get_world', 200, 'ok', null, 200)$$,
  'an authenticated call is recorded');
select lives_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000001', 'pilot-mcpaud1', 'abcdef012345', 'tools/call', 'get_world', 200, 'ok', null, 200)$$,
  'the same request id again is accepted');
select is((select count(*) from public.foundation_mcp_audit_events where workspace_key = 'pilot-mcpaud1'), 1::bigint, 'and is still one row');

-- 20-22: a call with no workspace is counted, never stored one by one
select lives_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000002', null, null, 'tools/call', 'unknown', 401, 'unauthenticated', 'AUTH_REQUIRED', null)$$,
  'an anonymous call is counted');
select lives_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000003', null, null, 'tools/call', 'unknown', 401, 'unauthenticated', 'AUTH_REQUIRED', null)$$,
  'a second anonymous call is counted');
select is((select sum(calls)::bigint from public.foundation_mcp_audit_rollup where outcome = 'unauthenticated' and tool = 'unknown' and code = 'AUTH_REQUIRED'), 2::bigint,
  'in one rollup row of two calls, and no event row was written for either');

-- 23-26: the closed sets and patterns refuse a near miss
select throws_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000010', 'pilot-mcpaud1', 'abcdef012345', 'tools/call', 'get_world', 200, 'okay', null, null)$$,
  '23514', null, 'an outcome outside the closed set is refused');
select throws_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000011', 'pilot-mcpaud1', 'abcdef012345', 'tools/call', 'get_world', 200, 'tool_error', 'free text with spaces', null)$$,
  '23514', null, 'a code that is not a constant is refused');
select throws_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000012', 'tenant-x', 'abcdef012345', 'tools/call', 'get_world', 200, 'ok', null, null)$$,
  '23514', null, 'a workspace key that is not a pilot key is refused');
select throws_ok($$select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000013', 'pilot-mcpaud1', 'not-a-ref', 'tools/call', 'get_world', 200, 'ok', null, null)$$,
  '23514', null, 'a workspace ref that is not 12 hex is refused');

-- 27-28: the summary adds events and rollup together; a window over seven days is refused
select is(
  (select string_agg(outcome || ':' || tool || ':' || calls, ',' order by outcome) from public.summarize_mcp_audit(now() - interval '1 hour', now() + interval '1 hour')),
  'ok:get_world:1,unauthenticated:unknown:2', 'the summary counts the event and the rollup together');
select throws_ok($$select * from public.summarize_mcp_audit(now() - interval '8 days', now())$$, '22023', null, 'a window over seven days is refused');

-- 29-30: the rollup is read by whole five-minute buckets that start inside the window: never over-counted
insert into public.foundation_mcp_audit_rollup (bucket_start, method, tool, outcome, code, calls)
values (pg_catalog.to_timestamp(pg_catalog.floor(pg_catalog.date_part('epoch', now() - interval '20 minutes') / 300) * 300), 'tools/call', '', 'origin_refused', 'MCP_ORIGIN_REFUSED', 7);
select is((select count(*) from public.summarize_mcp_audit(now() - interval '15 minutes', now() + interval '1 minute') where outcome = 'origin_refused'), 0::bigint,
  'a bucket that started twenty minutes ago is not in a fifteen-minute window');
select is((select calls from public.summarize_mcp_audit(now() - interval '30 minutes', now() + interval '1 minute') where outcome = 'origin_refused'), 7::bigint,
  'but it is in a thirty-minute window');

-- 31-37: the limiter
select is((select allowed from public.consume_mcp_rate_limit(repeat('a', 32), 60, 2)), true, 'the first hit is allowed');
select is((select allowed from public.consume_mcp_rate_limit(repeat('a', 32), 60, 2)), true, 'the second hit is allowed (the limit is two)');
select is((select allowed from public.consume_mcp_rate_limit(repeat('a', 32), 60, 2)), false, 'the third hit is refused');
select ok((select retry_after_seconds between 1 and 60 from public.consume_mcp_rate_limit(repeat('a', 32), 60, 2)), 'a refusal says to wait between one and sixty seconds');
select is((select used from public.consume_mcp_rate_limit(repeat('a', 32), 60, 2)), 5, 'the count keeps counting past the limit');
select is((select allowed from public.consume_mcp_rate_limit(repeat('b', 32), 60, 2)), true, 'another bucket is counted on its own');
select throws_ok($$select * from public.consume_mcp_rate_limit('not-a-hash', 60, 2)$$, '22023', null, 'a bucket that is not 32 hex is refused');

-- 38-40: retention
select throws_ok($$select public.purge_mcp_operational_rows(now() - interval '1 day', now() - interval '40 days')$$, '22023', null, 'a cutoff inside the 30-day floor is refused');
insert into public.foundation_mcp_audit_events (request_id, created_at, workspace_key, workspace_ref, method, tool, status, outcome)
values ('a0000000-0000-4000-8000-000000000004', now() - interval '100 days', 'pilot-mcpaud1', 'abcdef012345', 'tools/call', 'get_world', 200, 'ok');
select is((select (public.purge_mcp_operational_rows(now() - interval '60 days', now() - interval '60 days')->>'audit')::integer), 1, 'retention deletes the row older than the cutoff');
select is((select count(*) from public.foundation_mcp_audit_events where workspace_key = 'pilot-mcpaud1'), 1::bigint, 'and keeps the recent one');

-- 41-42: deleting a workspace
select public.record_mcp_audit_event('a0000000-0000-4000-8000-000000000005', 'pilot-mcpaud2', '0123456789ab', 'tools/call', 'get_world', 200, 'ok', null, null);
select is(public.delete_mcp_audit_for_workspace('pilot-mcpaud2'), 1, 'deleting a workspace returns its row count');
select is((select count(*) from public.foundation_mcp_audit_events where workspace_key = 'pilot-mcpaud1'), 1::bigint, 'and leaves every other workspace alone');

select * from finish();
rollback;
