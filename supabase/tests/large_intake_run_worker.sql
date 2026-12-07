-- Large intake run worker (WO-LI-6, migration 20261207020000).
--
-- What it proves: the two new tables have RLS on, no policy and no table privilege for any role, and only
-- service_role may execute the six public functions; a batch is reserved once per (run, ordinal) and a
-- replay is the same reservation; the database takes a batch's credits, pages, bytes and files from the
-- stored quote and plan; an item that was not approved, or that is already in a batch that is not released,
-- cannot be chosen again (no double spend by construction); a batch past the customer's envelope, past what
-- the caller says the account holds, or on a run that is not running or is paused, is refused with a named
-- code; settlement charges at most what was reserved, is idempotent, refuses another observation over the
-- first, and a count above the approval holds the run (count_exceeds) in a way pause and resume cannot lift;
-- a released batch frees its items and cannot be settled; pause and resume are idempotent by key (a delivered
-- pause after a resume does not pause again), the first reason stands, and resume of a run that is not paused
-- is refused; the turn lease is exclusive for another holder and renewable by its own; the progress read is
-- scoped by workspace; the advisory lock of the workspace is taken by reserve, settle and control (pg_locks);
-- another workspace cannot see or move a run; the check constraints hold against a direct write.
--
-- Written with ok/is only, and safe to run a second time on the same database (one transaction that rolls back).
begin;
select plan(87);

create function pg_temp.w_try(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end;
$$;

create function pg_temp.w_quote() returns jsonb language sql as $$
  select jsonb_build_object(
    'items', jsonb_build_array(
      jsonb_build_object('id', 'a', 'maximumCredits', 60, 'reservedPages', 10),
      jsonb_build_object('id', 'b', 'maximumCredits', 120, 'reservedPages', 20),
      jsonb_build_object('id', 'c', 'maximumCredits', 30, 'reservedPages', 5)),
    'fit', jsonb_build_object('coveredIds', jsonb_build_array('a', 'b', 'c'), 'heldIds', jsonb_build_array()));
$$;

create function pg_temp.w_plan() returns jsonb language sql as $$
  select jsonb_build_object('files', jsonb_build_array(
    jsonb_build_object('id', 'a', 'bytes', 1000), jsonb_build_object('id', 'b', 'bytes', 2000), jsonb_build_object('id', 'c', 'bytes', 500)));
$$;

-- A run that is quoted (state 'quoted'), approved for a, b and c (210 credits) and, optionally, running.
create function pg_temp.w_run(p_ws text, p_run uuid, p_running boolean default true) returns void language plpgsql as $$
begin
  perform public.create_foundation_intake_run(p_ws, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', p_run, pg_temp.w_plan(),
    pg_temp.w_quote(), 'sha256:' || repeat('a', 64), 'sha256:' || repeat('b', 64), 'fp-1');
  if p_running then
    perform public.approve_foundation_intake_run(p_ws, p_run, public.foundation_intake_run_receipt_key(p_run, 'approved', 'w'),
      'sha256:' || repeat('b', 64), 'fp-1', '["a","b","c"]'::jsonb, 210, 100000);
    perform public.transition_foundation_intake_run(p_ws, p_run, public.foundation_intake_run_receipt_key(p_run, 'running', 'w'), 'running');
  end if;
end;
$$;

create function pg_temp.w_reserve(p_ws text, p_run uuid, p_ordinal integer, p_ids jsonb, p_left integer default 100000)
returns jsonb language sql as $$
  select public.reserve_foundation_intake_batch(p_ws, p_run, p_ordinal, p_ids, p_left);
$$;

create function pg_temp.w_key(p_run uuid, p_action text, p_disc text) returns text language sql as $$
  select 'ck-' || encode(sha256(convert_to(p_run::text || '|' || p_action || '|' || p_disc, 'UTF8')), 'hex');
$$;

create function pg_temp.w_locked(p_ws text) returns boolean language sql as $$
  select exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
       and l.classid::bigint = ((hashtextextended('foundation_intake_run:' || p_ws, 0) >> 32) & 4294967295)
       and l.objid::bigint = (hashtextextended('foundation_intake_run:' || p_ws, 0) & 4294967295));
$$;

-- A running run written directly, so that no function has taken the workspace lock yet.
create function pg_temp.w_raw(p_ws text, p_run uuid, p_batch boolean) returns void language plpgsql as $$
begin
  insert into public.foundation_intake_runs (run_id, workspace_key, user_id, state, version, plan_digest, quote_digest, price_fingerprint,
    plan, quote, approved_item_ids, approved_maximum_credits)
  values (p_run, p_ws, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'running', 5, 'sha256:' || repeat('a', 64), 'sha256:' || repeat('b', 64), 'fp-1',
    pg_temp.w_plan(), pg_temp.w_quote(), '["a","b","c"]'::jsonb, 210);
  if p_batch then
    insert into public.foundation_intake_run_batches (run_id, ordinal, item_ids, files, bytes, pages, credits, state)
    values (p_run, 1, '["a"]'::jsonb, 1, 1000, 10, 60, 'reserved');
  end if;
end;
$$;

-- 1. Access.
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_intake_run_batches'::regclass), 'RLS is on for batches');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_intake_run_controls'::regclass), 'RLS is on for controls');
select ok(not exists (select 1 from pg_policies where schemaname = 'public'
                       and tablename in ('foundation_intake_run_batches', 'foundation_intake_run_controls')), 'neither table has a policy');
select is((select string_agg(t || ':' || r || ':' || p, ',' order by t, r, p)
             from unnest(array['public.foundation_intake_run_batches', 'public.foundation_intake_run_controls']) as t,
                  unnest(array['anon', 'authenticated', 'service_role']) as r,
                  unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p
            where has_table_privilege(r, t, p)), null::text, 'no client role and not service_role holds any table privilege');
select ok(has_function_privilege('service_role', 'public.reserve_foundation_intake_batch(text, uuid, integer, jsonb, integer)', 'EXECUTE'), 'service_role may reserve');
select ok(has_function_privilege('service_role', 'public.settle_foundation_intake_batch(text, uuid, integer, integer, integer)', 'EXECUTE'), 'service_role may settle');
select ok(has_function_privilege('service_role', 'public.release_foundation_intake_batch(text, uuid, integer)', 'EXECUTE'), 'service_role may release');
select ok(has_function_privilege('service_role', 'public.control_foundation_intake_run(text, uuid, text, text, text)', 'EXECUTE'), 'service_role may control');
select ok(has_function_privilege('service_role', 'public.claim_foundation_intake_turn(text, uuid, text, integer)', 'EXECUTE'), 'service_role may claim');
select ok(has_function_privilege('service_role', 'public.read_foundation_intake_run_progress(text, uuid)', 'EXECUTE'), 'service_role may read progress');
select ok(not has_function_privilege('authenticated', 'public.reserve_foundation_intake_batch(text, uuid, integer, jsonb, integer)', 'EXECUTE'), 'a signed-in user may not reserve');
select ok(not has_function_privilege('anon', 'public.settle_foundation_intake_batch(text, uuid, integer, integer, integer)', 'EXECUTE'), 'anon may not settle');

-- 2. A running run.
select pg_temp.w_run('pilot-w1', '11111111-1111-4111-8111-111111111111');
select is((select state from public.foundation_intake_runs where run_id = '11111111-1111-4111-8111-111111111111'), 'running', 'the run is running');
select ok((select pause_reason is null and turn_holder is null from public.foundation_intake_runs where run_id = '11111111-1111-4111-8111-111111111111'), 'a new run is not paused and has no lease');

-- 3. Reserve.
create temp table w_r1 as select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 1, '["a","b"]'::jsonb) as r;
select is((select r ->> 'replayed' from w_r1), 'false', 'a first reservation is not a replay');
select is((select r -> 'batch' ->> 'state' from w_r1), 'reserved', 'the batch is reserved');
select is((select (r -> 'batch' ->> 'credits')::integer from w_r1), 180, 'the credits come from the stored quote (60 + 120)');
select is((select (r -> 'batch' ->> 'pages')::integer from w_r1), 30, 'the pages come from the stored quote (10 + 20)');
select is((select (r -> 'batch' ->> 'bytes')::bigint from w_r1), 3000::bigint, 'the bytes come from the stored plan (1000 + 2000)');
select is((select (r -> 'batch' ->> 'files')::integer from w_r1), 2, 'the files are counted');
select is((select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 1, '["a","b"]'::jsonb) ->> 'replayed'), 'true', 'the same ordinal for the same items is a replay');
select is((select count(*)::integer from public.foundation_intake_run_batches where run_id = '11111111-1111-4111-8111-111111111111'), 1, 'a replay writes no second batch');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 1, '["c"]'::jsonb)$q$) like '23505:%foundation_intake_run_batch_conflict%', 'the same ordinal for other items is refused');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, '["b","c"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_item_reserved%', 'an item already reserved cannot be chosen again');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, '["zzz"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_item_not_approved%', 'an item that was not approved is refused');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, '["c","c"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_item_not_approved%', 'an item twice in one batch is refused');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, '[]'::jsonb)$q$) like '22023:%foundation_intake_run_invalid%', 'an empty batch is invalid');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-other', '11111111-1111-4111-8111-111111111111', 2, '["c"]'::jsonb)$q$) like 'P0002:%foundation_intake_run_not_found%', 'another workspace cannot reserve on the run');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, '["c"]'::jsonb, 10)$q$) like 'P0001:%foundation_intake_run_batch_allowance%', 'a batch the account cannot cover is refused');
select is((select count(*)::integer from public.foundation_intake_run_batches where run_id = '11111111-1111-4111-8111-111111111111'), 1, 'a refused batch writes nothing');
update public.foundation_intake_runs set approved_maximum_credits = 200 where run_id = '11111111-1111-4111-8111-111111111111';
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, '["c"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_envelope_exceeded%', 'a batch past the envelope (180 + 30 > 200) is refused');
update public.foundation_intake_runs set approved_maximum_credits = 210 where run_id = '11111111-1111-4111-8111-111111111111';
select is((select pg_temp.w_reserve('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, '["c"]'::jsonb) -> 'batch' ->> 'state'), 'reserved', 'the last item fits the envelope exactly');

-- 4. Settle: at most what was reserved; a count above the approval holds the run.
create temp table w_s1 as select public.settle_foundation_intake_batch('pilot-w1', '11111111-1111-4111-8111-111111111111', 1, 150, 25) as r;
select is((select r -> 'batch' ->> 'state' from w_s1), 'settled', 'a batch settles');
select is((select (r -> 'batch' ->> 'settled_credits')::integer from w_s1), 150, 'it is charged what was observed when that is below the reservation');
select is((select r ->> 'held' from w_s1), 'false', 'an observation within the approval does not hold the run');
select is(public.settle_foundation_intake_batch('pilot-w1', '11111111-1111-4111-8111-111111111111', 1, 150, 25) ->> 'replayed', 'true', 'the same observation again is a replay');
select ok(pg_temp.w_try($q$select public.settle_foundation_intake_batch('pilot-w1', '11111111-1111-4111-8111-111111111111', 1, 100, 25)$q$) like '23505:%foundation_intake_run_batch_conflict%', 'another observation is not accepted over the first');
select ok(pg_temp.w_try($q$select public.release_foundation_intake_batch('pilot-w1', '11111111-1111-4111-8111-111111111111', 1)$q$) like 'P0001:%foundation_intake_run_batch_settled%', 'a settled batch cannot be released');
select ok(pg_temp.w_try($q$select public.settle_foundation_intake_batch('pilot-w1', '11111111-1111-4111-8111-111111111111', 9, 1, 1)$q$) like 'P0002:%foundation_intake_run_batch_not_found%', 'a batch that does not exist cannot be settled');
create temp table w_s2 as select public.settle_foundation_intake_batch('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, 45, 5) as r;
select is((select (r -> 'batch' ->> 'settled_credits')::integer from w_s2), 30, 'a reader that reports more credits than reserved is charged the reservation, no more');
select is((select r ->> 'held' from w_s2), 'true', 'and the run is held');
select is((select (r -> 'batch' ->> 'exceeded')::boolean from w_s2), true, 'the batch records that it exceeded');
select is((select pause_reason from public.foundation_intake_runs where run_id = '11111111-1111-4111-8111-111111111111'), 'count_exceeds', 'the run is paused for count_exceeds');
select ok(pg_temp.w_try(format($q$select public.control_foundation_intake_run('pilot-w1', '11111111-1111-4111-8111-111111111111', %L, 'resume')$q$, pg_temp.w_key('11111111-1111-4111-8111-111111111111', 'resume', 'x'))) like 'P0001:%foundation_intake_run_hold%', 'the customer cannot lift a count_exceeds hold');
select is(public.control_foundation_intake_run('pilot-w1', '11111111-1111-4111-8111-111111111111', pg_temp.w_key('11111111-1111-4111-8111-111111111111', 'pause', 'x'), 'pause', 'customer') ->> 'pause_reason', 'count_exceeds', 'a customer pause does not overwrite the hold');
select is(public.settle_foundation_intake_batch('pilot-w1', '11111111-1111-4111-8111-111111111111', 2, 45, 5) ->> 'replayed', 'true', 'a replay of the exceeding settlement is the same settlement');

-- 5. Pause and resume are idempotent by key.
select pg_temp.w_run('pilot-w2', '22222222-2222-4222-8222-222222222222');
select is(public.control_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', pg_temp.w_key('22222222-2222-4222-8222-222222222222', 'pause', 'k1'), 'pause', 'customer') ->> 'pause_reason', 'customer', 'a customer pause pauses');
select is(public.control_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', pg_temp.w_key('22222222-2222-4222-8222-222222222222', 'pause', 'k1'), 'pause', 'customer') ->> 'replayed', 'true', 'the same pause again is a replay');
select ok(pg_temp.w_try(format($q$select public.control_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', %L, 'resume')$q$, pg_temp.w_key('22222222-2222-4222-8222-222222222222', 'pause', 'k1'))) like '23505:%foundation_intake_run_key_conflict%', 'a key used for a pause cannot be a resume');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w2', '22222222-2222-4222-8222-222222222222', 1, '["a"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_paused%', 'a paused run reserves nothing');
select is(public.control_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', pg_temp.w_key('22222222-2222-4222-8222-222222222222', 'resume', 'k2'), 'resume') ->> 'pause_reason', null::text, 'a resume clears the pause');
select ok(pg_temp.w_try(format($q$select public.control_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', %L, 'resume')$q$, pg_temp.w_key('22222222-2222-4222-8222-222222222222', 'resume', 'k3'))) like 'P0001:%foundation_intake_run_not_paused%', 'resuming a run that is not paused is refused');
select is(public.control_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', pg_temp.w_key('22222222-2222-4222-8222-222222222222', 'pause', 'k1'), 'pause', 'customer') ->> 'replayed', 'true', 'a pause delivered again after a resume is a replay');
select ok((select pause_reason is null from public.foundation_intake_runs where run_id = '22222222-2222-4222-8222-222222222222'), 'and does not pause the run again');
select ok(pg_temp.w_try(format($q$select public.control_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', %L, 'pause', 'count_exceeds')$q$, pg_temp.w_key('22222222-2222-4222-8222-222222222222', 'pause', 'k4'))) like '22023:%foundation_intake_run_invalid%', 'a caller cannot pause for count_exceeds');
select pg_temp.w_run('pilot-w2', '33333333-3333-4333-8333-333333333333', false);
select ok(pg_temp.w_try(format($q$select public.control_foundation_intake_run('pilot-w2', '33333333-3333-4333-8333-333333333333', %L, 'pause', 'customer')$q$, pg_temp.w_key('33333333-3333-4333-8333-333333333333', 'pause', 'k1'))) like 'P0001:%foundation_intake_run_not_running%', 'a run that is not running cannot be paused');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w2', '33333333-3333-4333-8333-333333333333', 1, '["a"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_not_running%', 'a run that is not running reserves nothing');

-- 6. Release frees the items.
select is(pg_temp.w_reserve('pilot-w2', '22222222-2222-4222-8222-222222222222', 1, '["a"]'::jsonb) -> 'batch' ->> 'credits', '60', 'a batch on the second run');
select is(public.release_foundation_intake_batch('pilot-w2', '22222222-2222-4222-8222-222222222222', 1) -> 'batch' ->> 'state', 'released', 'it is released');
select is(public.release_foundation_intake_batch('pilot-w2', '22222222-2222-4222-8222-222222222222', 1) ->> 'replayed', 'true', 'releasing it again is a replay');
select is(pg_temp.w_reserve('pilot-w2', '22222222-2222-4222-8222-222222222222', 2, '["a"]'::jsonb) -> 'batch' ->> 'state', 'reserved', 'its item can be reserved again, under the next ordinal');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w2', '22222222-2222-4222-8222-222222222222', 1, '["a"]'::jsonb)$q$) like '23505:%foundation_intake_run_batch_conflict%', 'a released ordinal is not reused');
select ok(pg_temp.w_try($q$select public.settle_foundation_intake_batch('pilot-w2', '22222222-2222-4222-8222-222222222222', 1, 1, 1)$q$) like 'P0001:%foundation_intake_run_batch_released%', 'a released batch cannot be settled');

-- 7. The lease.
select is(public.claim_foundation_intake_turn('pilot-w2', '22222222-2222-4222-8222-222222222222', 'holder-aaaa', 60) ->> 'granted', 'true', 'the first holder gets the turn');
select is(public.claim_foundation_intake_turn('pilot-w2', '22222222-2222-4222-8222-222222222222', 'holder-bbbb', 60) ->> 'granted', 'false', 'another holder does not');
select is(public.claim_foundation_intake_turn('pilot-w2', '22222222-2222-4222-8222-222222222222', 'holder-aaaa', 60) ->> 'granted', 'true', 'the holder renews its own turn');
select is(public.claim_foundation_intake_turn('pilot-w2', '22222222-2222-4222-8222-222222222222', 'holder-aaaa', 0) ->> 'granted', 'true', 'the holder gives the turn up');
select is(public.claim_foundation_intake_turn('pilot-w2', '22222222-2222-4222-8222-222222222222', 'holder-bbbb', 60) ->> 'granted', 'true', 'and another holder can take it');
select ok(pg_temp.w_try($q$select public.claim_foundation_intake_turn('pilot-other', '22222222-2222-4222-8222-222222222222', 'holder-bbbb', 60)$q$) like 'P0002:%foundation_intake_run_not_found%', 'another workspace cannot take the turn');

-- 8. Progress is scoped by workspace.
select is(jsonb_array_length(public.read_foundation_intake_run_progress('pilot-w2', '22222222-2222-4222-8222-222222222222') -> 'batches'), 2, 'progress lists the run''s batches');
select is((public.read_foundation_intake_run_progress('pilot-w2', '22222222-2222-4222-8222-222222222222') ->> 'control_count')::integer, 2, 'and counts the controls that were recorded');
select is(public.read_foundation_intake_run_progress('pilot-other', '22222222-2222-4222-8222-222222222222'), null, 'another workspace reads nothing');
select is(public.read_foundation_intake_run_progress('pilot-w2', '99999999-9999-4999-8999-999999999999'), null, 'a run that does not exist reads nothing');

-- 9. After a cancel the spend that already happened is still recorded.
select public.transition_foundation_intake_run('pilot-w2', '22222222-2222-4222-8222-222222222222', public.foundation_intake_run_receipt_key('22222222-2222-4222-8222-222222222222', 'cancelled', 'x'), 'cancelled');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w2', '22222222-2222-4222-8222-222222222222', 3, '["b"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_not_running%', 'a cancelled run reserves nothing');
select is(public.settle_foundation_intake_batch('pilot-w2', '22222222-2222-4222-8222-222222222222', 2, 60, 10) -> 'batch' ->> 'state', 'settled', 'a batch that was running when the run was cancelled still settles');

-- 10. The tables hold their own rules against a direct write.
select ok(pg_temp.w_try($q$insert into public.foundation_intake_run_batches (run_id, ordinal, item_ids, files, bytes, pages, credits, state, settled_credits, settled_pages)
  values ('22222222-2222-4222-8222-222222222222', 7, '["a"]', 1, 1, 1, 10, 'settled', 11, 1)$q$) like '23514:%', 'a settled batch cannot be charged more than it reserved');
select ok(pg_temp.w_try($q$insert into public.foundation_intake_run_batches (run_id, ordinal, item_ids, files, bytes, pages, credits, state, settled_credits, settled_pages)
  values ('22222222-2222-4222-8222-222222222222', 7, '["a"]', 1, 1, 1, 10, 'reserved', 5, 1)$q$) like '23514:%', 'a reserved batch carries no settlement');
select ok(pg_temp.w_try($q$update public.foundation_intake_runs set pause_reason = 'whenever' where run_id = '22222222-2222-4222-8222-222222222222'$q$) like '23514:%', 'a pause reason is one of the four');
select ok(pg_temp.w_try($q$insert into public.foundation_intake_run_controls (run_id, control_key, action) values ('22222222-2222-4222-8222-222222222222', 'not-a-key', 'pause')$q$) like '23514:%', 'a control key has its own shape');

-- 10b. An item the quote lists but the customer did not approve cannot be reserved (the quote holds a, b and c; the approval is narrowed below).
select pg_temp.w_raw('pilot-w3', 'bbbbbbb1-0000-4000-8000-000000000001', false);
update public.foundation_intake_runs set approved_item_ids = '["a","b"]'::jsonb where run_id = 'bbbbbbb1-0000-4000-8000-000000000001';
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w3', 'bbbbbbb1-0000-4000-8000-000000000001', 1, '["c"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_item_not_approved%', 'an item the quote lists but the customer did not approve is refused');
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w3', 'bbbbbbb1-0000-4000-8000-000000000001', 1, '["a","c"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_item_not_approved%', 'and so is a batch that holds one such item among approved ones');
update public.foundation_intake_runs set approved_item_ids = null, approved_maximum_credits = null where run_id = 'bbbbbbb1-0000-4000-8000-000000000001';
select ok(pg_temp.w_try($q$select pg_temp.w_reserve('pilot-w3', 'bbbbbbb1-0000-4000-8000-000000000001', 1, '["a"]'::jsonb)$q$) like 'P0001:%foundation_intake_run_item_not_approved%', 'a run with no approval reserves nothing');

-- 11. Each writer takes the workspace advisory lock (a fresh workspace each, so no earlier call holds it).
select pg_temp.w_raw('pilot-lk1', 'aaaaaaa1-0000-4000-8000-000000000001', false);
select pg_temp.w_raw('pilot-lk2', 'aaaaaaa2-0000-4000-8000-000000000002', true);
select pg_temp.w_raw('pilot-lk3', 'aaaaaaa3-0000-4000-8000-000000000003', true);
select pg_temp.w_raw('pilot-lk4', 'aaaaaaa4-0000-4000-8000-000000000004', false);
select ok(not pg_temp.w_locked('pilot-lk1') and not pg_temp.w_locked('pilot-lk2') and not pg_temp.w_locked('pilot-lk3') and not pg_temp.w_locked('pilot-lk4'), 'before any call, nothing holds the four workspaces');
select pg_temp.w_reserve('pilot-lk1', 'aaaaaaa1-0000-4000-8000-000000000001', 1, '["a"]'::jsonb);
select ok(pg_temp.w_locked('pilot-lk1') and not pg_temp.w_locked('pilot-lk2'), 'reserve takes the workspace lock');
select public.settle_foundation_intake_batch('pilot-lk2', 'aaaaaaa2-0000-4000-8000-000000000002', 1, 10, 1);
select ok(pg_temp.w_locked('pilot-lk2') and not pg_temp.w_locked('pilot-lk3'), 'settle takes the workspace lock');
select public.release_foundation_intake_batch('pilot-lk3', 'aaaaaaa3-0000-4000-8000-000000000003', 1);
select ok(pg_temp.w_locked('pilot-lk3') and not pg_temp.w_locked('pilot-lk4'), 'release takes the workspace lock');
select public.control_foundation_intake_run('pilot-lk4', 'aaaaaaa4-0000-4000-8000-000000000004', pg_temp.w_key('aaaaaaa4-0000-4000-8000-000000000004', 'pause', 'k'), 'pause', 'customer');
select ok(pg_temp.w_locked('pilot-lk4'), 'control takes the workspace lock');

select * from finish();
rollback;
