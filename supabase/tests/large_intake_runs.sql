-- Large intake runs (WO-LI-1, migration 20261130013000).
--
-- What it proves: the two tables have RLS on, no policy and no table privilege for any role, and only
-- service_role may execute the five public functions; a run is created planned -> quoted in one
-- transaction and a retry reaches the same run (a different digest, workspace or user does not); the
-- receipt key is the one the application derives; approval is the only way out of 'quoted', is refused
-- for a wrong digest, a changed price, an expired quote (the server's clock), an item the quote did not
-- cover, a duplicated item, credits that are not the quote's own, and credits above what is left; a
-- replayed key changes nothing and the same key for another target is refused; failure states need
-- their code, every other state forbids one; terminal states stay terminal; the check constraints hold
-- against a direct write; a run of another workspace is not found; the per-minute rate window counts
-- and refuses; a NEW run is refused past the open-run and daily caps while a retry of an existing run
-- is answered; and approvals are counted against each other, so one balance cannot be approved twice
-- (sections 8-10).
--
-- Written with ok/is only, and safe to run a second time on the same database (everything is in one
-- transaction that rolls back).
begin;
select plan(96);

create function pg_temp.li_try(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end;
$$;

create function pg_temp.li_quote() returns jsonb language sql as $$
  select jsonb_build_object(
    'items', jsonb_build_array(
      jsonb_build_object('id', 'a', 'maximumCredits', 60),
      jsonb_build_object('id', 'b', 'maximumCredits', 120),
      jsonb_build_object('id', 'c', 'maximumCredits', 30)),
    'fit', jsonb_build_object('coveredIds', jsonb_build_array('a', 'b'), 'heldIds', jsonb_build_array('c')));
$$;

create function pg_temp.li_create(p_workspace text default 'pilot-li1', p_quote_digest text default null,
                                  p_user uuid default 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
returns jsonb language sql as $$
  select public.create_foundation_intake_run(
    p_workspace, p_user, '11111111-1111-4111-8111-111111111111', jsonb_build_object('files', jsonb_build_array()),
    pg_temp.li_quote(), 'sha256:' || repeat('a', 64), coalesce(p_quote_digest, 'sha256:' || repeat('b', 64)), 'fp-1');
$$;

create function pg_temp.li_key(p_to text, p_disc text) returns text language sql as $$
  select public.foundation_intake_run_receipt_key('11111111-1111-4111-8111-111111111111', p_to, p_disc);
$$;

create function pg_temp.li_approve(p_key text, p_ids jsonb, p_max integer, p_left integer,
                                   p_digest text default null, p_fp text default 'fp-1', p_workspace text default 'pilot-li1')
returns jsonb language sql as $$
  select public.approve_foundation_intake_run(p_workspace, '11111111-1111-4111-8111-111111111111', p_key,
    coalesce(p_digest, 'sha256:' || repeat('b', 64)), p_fp, p_ids, p_max, p_left);
$$;

create function pg_temp.li_move(p_key text, p_to text, p_code text default null, p_workspace text default 'pilot-li1')
returns jsonb language sql as $$
  select public.transition_foundation_intake_run(p_workspace, '11111111-1111-4111-8111-111111111111', p_key, p_to, p_code);
$$;

create function pg_temp.li_run(p_ws text, p_run uuid, p_max_open integer default 5, p_max_day integer default 50)
returns jsonb language sql as $$
  select public.create_foundation_intake_run(p_ws, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', p_run, jsonb_build_object('files', jsonb_build_array()),
    pg_temp.li_quote(), 'sha256:' || repeat('a', 64), 'sha256:' || repeat('b', 64), 'fp-1', p_max_open, p_max_day);
$$;

create function pg_temp.li_ok(p_ws text, p_run uuid, p_ids jsonb, p_max integer, p_left integer, p_disc text)
returns jsonb language sql as $$
  select public.approve_foundation_intake_run(p_ws, p_run, public.foundation_intake_run_receipt_key(p_run, 'approved', p_disc),
    'sha256:' || repeat('b', 64), 'fp-1', p_ids, p_max, p_left);
$$;

create function pg_temp.li_mv(p_ws text, p_run uuid, p_to text, p_code text default null)
returns jsonb language sql as $$
  select public.transition_foundation_intake_run(p_ws, p_run, public.foundation_intake_run_receipt_key(p_run, p_to, 'x'), p_to, p_code);
$$;

-- 1. Access.
select has_table('public', 'foundation_intake_runs', 'the runs table exists');
select has_table('public', 'foundation_intake_run_events', 'the receipt table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_intake_runs'::regclass), 'RLS is on for runs');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_intake_run_events'::regclass), 'RLS is on for receipts');
select ok(not exists (select 1 from pg_policies where schemaname = 'public'
                       and tablename in ('foundation_intake_runs', 'foundation_intake_run_events')), 'neither table has a policy');
select is((select string_agg(t || ':' || r || ':' || p, ',' order by t, r, p)
             from unnest(array['public.foundation_intake_runs', 'public.foundation_intake_run_events']) as t,
                  unnest(array['anon', 'authenticated', 'service_role']) as r,
                  unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p
            where has_table_privilege(r, t, p)), null, 'no client role and not service_role holds any table privilege');
select ok(has_function_privilege('service_role', 'public.create_foundation_intake_run(text, uuid, uuid, jsonb, jsonb, text, text, text, integer, integer)', 'EXECUTE'), 'service_role may create');
select ok(has_function_privilege('service_role', 'public.approve_foundation_intake_run(text, uuid, text, text, text, jsonb, integer, integer)', 'EXECUTE'), 'service_role may approve');
select ok(has_function_privilege('service_role', 'public.transition_foundation_intake_run(text, uuid, text, text, text)', 'EXECUTE'), 'service_role may transition');
select ok(has_function_privilege('service_role', 'public.read_foundation_intake_run(text, uuid)', 'EXECUTE'), 'service_role may read');
select ok(not has_function_privilege('authenticated', 'public.create_foundation_intake_run(text, uuid, uuid, jsonb, jsonb, text, text, text, integer, integer)', 'EXECUTE'), 'a signed-in user may not create');
select ok(not has_function_privilege('anon', 'public.transition_foundation_intake_run(text, uuid, text, text, text)', 'EXECUTE'), 'anon may not transition');
select ok(not has_function_privilege('authenticated', 'public.foundation_intake_run_receipt_key(uuid, text, text)', 'EXECUTE'), 'the helpers are not callable by a client');

-- 2. The transition table.
select is((select count(*)::integer
             from unnest(array['planned', 'quoted', 'approved', 'splitting', 'running', 'done', 'failed_operational', 'failed_semantic', 'cancelled']) as a,
                  unnest(array['planned', 'quoted', 'approved', 'splitting', 'running', 'done', 'failed_operational', 'failed_semantic', 'cancelled']) as b
            where public.foundation_intake_run_transition_allowed(a, b)), 21, 'twenty-one moves are allowed');
select is((select count(*)::integer
             from unnest(array['done', 'failed_semantic', 'cancelled']) as a,
                  unnest(array['planned', 'quoted', 'approved', 'splitting', 'running', 'done', 'failed_operational', 'failed_semantic', 'cancelled']) as b
            where public.foundation_intake_run_transition_allowed(a, b)), 0, 'a terminal state has no way out');

-- 3. Create.
select is((pg_temp.li_create() ->> 'created'), 'true', 'a run is created');
select is((select state || ':' || version from public.foundation_intake_runs), 'quoted:2', 'planned then quoted in one step');
select is((select count(*)::integer from public.foundation_intake_run_events), 2, 'two receipts');
select is((select receipt_key from public.foundation_intake_run_events where to_state = 'planned'),
  'tk-' || encode(sha256(convert_to('11111111-1111-4111-8111-111111111111|planned|create', 'UTF8')), 'hex'),
  'the key is tk- plus sha256(run | target | discriminator)');
select is((pg_temp.li_create() ->> 'created'), 'false', 'a retry reaches the same run');
select is((select count(*)::integer from public.foundation_intake_run_events), 2, 'and writes no receipt');
select ok(pg_temp.li_try($$select pg_temp.li_create('pilot-li1', 'sha256:' || repeat('c', 64))$$) like '%foundation_intake_run_conflict%', 'another digest under the same id is refused');
select ok(pg_temp.li_try($$select pg_temp.li_create('pilot-li2')$$) like '%foundation_intake_run_conflict%', 'another workspace under the same id is refused');
select ok(pg_temp.li_try($$select pg_temp.li_create('workspace-without-prefix')$$) like '%foundation_intake_run_invalid%', 'an invalid workspace is refused');

-- 4. Read is scoped by workspace.
select is((public.read_foundation_intake_run('pilot-li1', '11111111-1111-4111-8111-111111111111') ->> 'state'), 'quoted', 'the owner workspace reads its run');
select ok(public.read_foundation_intake_run('pilot-li2', '11111111-1111-4111-8111-111111111111') is null, 'another workspace finds nothing');

-- 5. Approval.
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a"]'::jsonb, 60, 1000, 'sha256:' || repeat('d', 64))$$) like '%digest_mismatch%', 'a wrong digest is refused');
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a"]'::jsonb, 60, 1000, null, 'fp-2')$$) like '%quote_stale%', 'a changed price is refused');
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a","c"]'::jsonb, 90, 1000)$$) like '%item_not_covered%', 'an item the quote did not cover is refused');
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a","a"]'::jsonb, 120, 1000)$$) like '%item_not_covered%', 'a duplicated item is refused');
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a","b"]'::jsonb, 100, 1000)$$) like '%credits_mismatch%', 'credits that are not the quote''s own are refused');
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a","b"]'::jsonb, 180, 100)$$) like '%allowance_exceeded%', 'credits above what is left are refused');
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a"]'::jsonb, 60, 1000, null, 'fp-1', 'pilot-li2')$$) like '%not_found%', 'another workspace cannot approve');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('approved', 'q'), 'approved')$$) like '%approval_required%', 'the generic transition cannot approve');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('quoted', 'q'), 'quoted')$$) like '%foundation_intake_run_invalid%', 'nothing moves a run back to quoted');
update public.foundation_intake_runs set quote_issued_at = clock_timestamp() - interval '16 minutes';
select ok(pg_temp.li_try($$select pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a"]'::jsonb, 60, 1000)$$) like '%quote_stale%', 'an expired quote is refused on the server clock');
update public.foundation_intake_runs set quote_issued_at = clock_timestamp();
select is((pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a","b"]'::jsonb, 180, 1000) ->> 'replayed'), 'false', 'a covered selection is approved');
select is((select state || ':' || version || ':' || approved_maximum_credits from public.foundation_intake_runs), 'approved:3:180', 'approved, version 3, with the quote''s own credits');
select is((pg_temp.li_approve(pg_temp.li_key('approved', 'q'), '["a","b"]'::jsonb, 180, 1000) ->> 'replayed'), 'true', 'the same key replays');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('approved', 'q'), 'cancelled')$$) like '%key_conflict%', 'the same key for another target is refused');

-- 6. Failure, retry, cancel.
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('failed_operational', 's'), 'failed_operational')$$) like '%failure_code_required%', 'a failure needs a code');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('failed_operational', 's'), 'failed_operational', 'lowercase')$$) like '%failure_code_required%', 'a malformed code is refused');
select is((pg_temp.li_move(pg_temp.li_key('failed_operational', 's'), 'failed_operational', 'SPLITTER_UNAVAILABLE') ->> 'replayed'), 'false', 'an operational failure is recorded');
select is((select state || ':' || failure_class || ':' || failure_code from public.foundation_intake_runs), 'failed_operational:operational:SPLITTER_UNAVAILABLE', 'with its class and code');
select is((pg_temp.li_move(pg_temp.li_key('failed_operational', 's'), 'failed_operational', 'SPLITTER_UNAVAILABLE') ->> 'replayed'), 'true', 'the same failure replays');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('done', 'x'), 'done')$$) like '%transition_refused%', 'a failed run cannot jump to done');
select is((pg_temp.li_move(pg_temp.li_key('approved', 'retry-1'), 'approved') ->> 'replayed'), 'false', 'a retry returns to approved');
select ok((select failure_class is null and failure_code is null and approved_maximum_credits = 180 from public.foundation_intake_runs), 'the retry clears the failure and keeps the approval');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('cancelled', 'c'), 'cancelled', 'SOME_CODE')$$) like '%failure_code_not_allowed%', 'a non-failure state forbids a code');
select is((pg_temp.li_move(pg_temp.li_key('cancelled', 'c'), 'cancelled') ->> 'replayed'), 'false', 'cancel');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('running', 'z'), 'running')$$) like '%transition_refused%', 'a cancelled run does not run');
select ok(pg_temp.li_try($$select pg_temp.li_move(pg_temp.li_key('approved', 'retry-2'), 'approved')$$) like '%transition_refused%', 'a cancelled run is not approved again');

-- 7. The constraints hold against a direct write.
select ok(pg_temp.li_try($$update public.foundation_intake_runs set state = 'failed_semantic'$$) like '23514:%', 'a failure state without a code violates the check');
select ok(pg_temp.li_try($$insert into public.foundation_intake_run_events (run_id, receipt_key, to_state, version)
  values ('22222222-2222-4222-8222-222222222222', 'tk-' || repeat('a', 64), 'planned', 1)$$) like '23503:%', 'a receipt cannot exist without its run');

-- 8. The rate window (a caller with no API key still has a limit).
select ok(has_function_privilege('service_role', 'public.consume_foundation_intake_rate(text, text, integer)', 'EXECUTE'), 'service_role may meter');
select ok(not has_function_privilege('authenticated', 'public.consume_foundation_intake_rate(text, text, integer)', 'EXECUTE'), 'a signed-in user may not meter');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_intake_rate_windows'::regclass), 'RLS is on for the rate windows');
select ok(not has_table_privilege('service_role', 'public.foundation_intake_rate_windows', 'SELECT')
          and not has_table_privilege('authenticated', 'public.foundation_intake_rate_windows', 'INSERT'), 'no role holds a table privilege on the rate windows');
select is((public.consume_foundation_intake_rate('pilot-li6', 'plan', 2) ->> 'allowed'), 'true', 'the first call in a minute is allowed');
select is((public.consume_foundation_intake_rate('pilot-li6', 'plan', 2) ->> 'allowed'), 'true', 'the second is allowed');
select is((public.consume_foundation_intake_rate('pilot-li6', 'plan', 2) ->> 'allowed'), 'false', 'the third is refused at a limit of 2');
select ok((select (r ->> 'retry_after_seconds')::integer between 1 and 60 from (select public.consume_foundation_intake_rate('pilot-li6', 'plan', 2) as r) as x), 'a refusal says how long to wait');
select is((public.consume_foundation_intake_rate('pilot-li6', 'run_create', 2) ->> 'allowed'), 'true', 'another action has its own window');
select is((public.consume_foundation_intake_rate('pilot-li7', 'plan', 2) ->> 'allowed'), 'true', 'another workspace has its own window');
select is((select request_count from public.foundation_intake_rate_windows where workspace_key = 'pilot-li6' and action = 'plan'), 2, 'refused calls are not counted');
select ok(pg_temp.li_try($$select public.consume_foundation_intake_rate('pilot-li6', 'upload', 2)$$) like '%foundation_intake_run_invalid%', 'an unknown action is refused');
select ok(pg_temp.li_try($$select public.consume_foundation_intake_rate('pilot-li6', 'plan', 0)$$) like '%foundation_intake_run_invalid%', 'a limit of zero is refused');
select ok(pg_temp.li_try($$select public.consume_foundation_intake_rate('no-prefix', 'plan', 2)$$) like '%foundation_intake_run_invalid%', 'an invalid workspace is refused');

-- 9. Caps on new runs.
select is((pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000001', 1, 50) ->> 'created'), 'true', 'a first run is created under an open cap of 1');
select ok(pg_temp.li_try($$select pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000002', 1, 50)$$) like '%foundation_intake_run_open_cap%', 'a second NEW run is refused past the open cap');
select is((pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000001', 1, 50) ->> 'created'), 'false', 'a retry of the first run is answered, not capped');
select is((pg_temp.li_run('pilot-li8', 'a0000000-0000-4000-8000-000000000008', 1, 50) ->> 'created'), 'true', 'another workspace has its own cap');
select is((pg_temp.li_mv('pilot-li4', 'a0000000-0000-4000-8000-000000000001', 'cancelled') ->> 'replayed'), 'false', 'cancelling the first run');
select is((pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000002', 1, 50) ->> 'created'), 'true', 'a cancelled run is not open, so the second is created');
select ok(pg_temp.li_try($$select pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000003', 5, 1)$$) like '%foundation_intake_run_daily_cap%', 'the daily cap refuses a NEW run');
select is((pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000002', 5, 1) ->> 'created'), 'false', 'and still answers a retry');
update public.foundation_intake_runs set quote_issued_at = clock_timestamp() - interval '16 minutes' where workspace_key = 'pilot-li4';
select is((pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000004', 1, 50) ->> 'created'), 'true', 'a quote older than 15 minutes is not open');
select ok(pg_temp.li_try($$select pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000005', 0, 50)$$) like '%foundation_intake_run_invalid%', 'an open cap of zero is refused');
select ok(pg_temp.li_try($$select pg_temp.li_run('pilot-li4', 'a0000000-0000-4000-8000-000000000005', 5, 5000)$$) like '%foundation_intake_run_invalid%', 'a daily cap above the maximum is refused');

-- 10. Approvals are counted against each other (the same balance is not spent twice).
select is((pg_temp.li_run('pilot-li5', 'b0000000-0000-4000-8000-00000000000a') ->> 'created'), 'true', 'run A is created');
select is((pg_temp.li_run('pilot-li5', 'b0000000-0000-4000-8000-00000000000b') ->> 'created'), 'true', 'run B is created');
select is((pg_temp.li_run('pilot-li5', 'b0000000-0000-4000-8000-00000000000c') ->> 'created'), 'true', 'run C is created');
select is((pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000a', '["a","b"]'::jsonb, 180, 200, 'q') ->> 'replayed'), 'false', 'A is approved for 180 of 200');
select ok(pg_temp.li_try($$select pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000b', '["a"]'::jsonb, 60, 200, 'q')$$) like '%foundation_intake_run_allowance_committed%', 'B for 60 is refused: 180 is already spoken for');
select is((pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000a', '["a","b"]'::jsonb, 180, 0, 'q') ->> 'replayed'), 'true', 'the first approval still replays after the balance is committed');
select is((pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000b', '["a"]'::jsonb, 60, 240, 'q') ->> 'replayed'), 'false', 'B fits exactly when the balance is 240');
select ok(pg_temp.li_try($$select pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000c', '["a"]'::jsonb, 60, 100, 'q')$$) like '%foundation_intake_run_allowance_committed%', 'C is refused: 240 of its balance is committed');
select is((pg_temp.li_mv('pilot-li5', 'b0000000-0000-4000-8000-00000000000a', 'failed_operational', 'SPLITTER_UNAVAILABLE') ->> 'replayed'), 'false', 'A fails operationally');
select ok(pg_temp.li_try($$select pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000c', '["a"]'::jsonb, 60, 100, 'q')$$) like '%foundation_intake_run_allowance_committed%', 'a failed-but-retryable run still holds what it was approved for');
select is((pg_temp.li_mv('pilot-li5', 'b0000000-0000-4000-8000-00000000000a', 'cancelled') ->> 'replayed'), 'false', 'A is cancelled');
select ok(pg_temp.li_try($$select pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000c', '["a"]'::jsonb, 60, 100, 'q')$$) like '%foundation_intake_run_allowance_committed%', 'C is still refused: B holds 60 of 100');
select is((pg_temp.li_mv('pilot-li5', 'b0000000-0000-4000-8000-00000000000b', 'cancelled') ->> 'replayed'), 'false', 'B is cancelled');
select is((pg_temp.li_ok('pilot-li5', 'b0000000-0000-4000-8000-00000000000c', '["a"]'::jsonb, 60, 100, 'q') ->> 'replayed'), 'false', 'C is approved once nothing else holds the balance');
select is((select coalesce(sum(approved_maximum_credits), 0)::integer from public.foundation_intake_runs
            where workspace_key = 'pilot-li5' and state in ('approved', 'splitting', 'running', 'failed_operational')), 60, 'what is held is exactly the unfinished approvals');
select is((pg_temp.li_run('pilot-li9', 'c0000000-0000-4000-8000-00000000000d') ->> 'created'), 'true', 'a run in another workspace');
select is((pg_temp.li_ok('pilot-li9', 'c0000000-0000-4000-8000-00000000000d', '["a","b"]'::jsonb, 180, 180, 'q') ->> 'replayed'), 'false', 'its approval is not counted against pilot-li5');

select * from finish();
rollback;
