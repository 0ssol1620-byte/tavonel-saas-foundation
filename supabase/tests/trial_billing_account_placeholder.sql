-- A free evaluation's billing account placeholder (migration 20261228000000).
--
-- The failure it closes: reserve_foundation_compute_v3 raised 23503 for every new trial, because the
-- reservation's workspace_key references foundation_billing_accounts and only Paddle ever wrote that row.
begin;
select plan(17);

-- Users 1-3 sign up; the trigger on auth.users gives each a workspace they own.
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
select '00000000-0000-0000-0000-000000000000',
  (lpad(i::text, 8, '0') || '-7b1a-4b1a-8b1a-7b1a7b1a7b1a')::uuid,
  'authenticated', 'authenticated', 'placeholder-' || i || '@example.invalid', '$2a$10$fixture', now(),
  '{"provider":"google","providers":["google"]}', '{}', now(), now()
from generate_series(1, 3) i;

create function pg_temp.uid(i integer) returns uuid language sql immutable as $$
  select (lpad(i::text, 8, '0') || '-7b1a-4b1a-8b1a-7b1a7b1a7b1a')::uuid
$$;
create function pg_temp.ws(i integer) returns text language sql immutable as $$
  select 'pilot-' || left(regexp_replace(pg_temp.uid(i)::text, '[^A-Za-z0-9]', '', 'g'), 16)
$$;
create function pg_temp.boot(i integer, workspace text) returns text language sql as $$
  select public.bootstrap_foundation_self_service_trial(
    pg_temp.uid(i), workspace,
    'hmac256:' || md5('device' || i) || md5('device' || i),
    'hmac256:' || md5('ip' || i) || md5('ip' || i),
    'google')->>'status'
$$;
create function pg_temp.accounts(i integer) returns integer language sql as $$
  select count(*)::integer from public.foundation_billing_accounts where workspace_key = pg_temp.ws(i)
$$;

select is(pg_temp.accounts(1), 0, 'signup alone creates no billing account');
select is(pg_temp.boot(1, pg_temp.ws(1)), 'trial', 'a new user starts a trial');
select results_eq(
  $$select user_id, access_plan, plan_code, subscription_status, credit_balance, lifetime_credits_purchased,
           paddle_customer_id, paddle_subscription_id, billing_hold, overage_enabled
      from public.foundation_billing_accounts where workspace_key = pg_temp.ws(1)$$,
  $$values (pg_temp.uid(1), null::text, null::text, 'inactive'::text, 0, 0, null::text, null::text, false, false)$$,
  'the trial account is a placeholder: no plan, no credits, no Paddle identity');

select is(
  public.reserve_foundation_compute_v3(pg_temp.ws(1), '7b1a0000-0000-4000-8000-000000000001', pg_temp.uid(1), 8, 8)
    ->>'billingSource',
  'trial', 'compute is reserved on the trial, with no foreign key violation');
select is((select credit_balance from public.foundation_billing_accounts where workspace_key = pg_temp.ws(1)), 0,
  'a trial hold does not touch the account balance');

select is(pg_temp.boot(1, pg_temp.ws(1)), 'trial', 'bootstrap again');
select is(pg_temp.accounts(1), 1, 'still exactly one account');

-- A trial that started before this migration has no row; its next bootstrap heals it.
delete from public.foundation_compute_reservations where workspace_key = pg_temp.ws(1);
delete from public.foundation_billing_accounts where workspace_key = pg_temp.ws(1);
select is(pg_temp.boot(1, pg_temp.ws(1)), 'trial', 'bootstrap of an existing trial');
select is(pg_temp.accounts(1), 1, 'the missing account is restored');

-- Bootstrap receives the ACTING workspace. A member of someone else's workspace must not take its account.
insert into public.foundation_workspace_members (workspace_key, user_id, role, state, accepted_at)
  values (pg_temp.ws(2), pg_temp.uid(3), 'member', 'active', now());
select is(pg_temp.boot(3, pg_temp.ws(2)), 'trial', 'trial bootstrap on another owner''s workspace');
select is(pg_temp.accounts(2), 0, 'no account is created for a workspace another user owns');

-- Meters: the placeholder is not a half-built purchase.
create function pg_temp.query_101() returns text language plpgsql as $$
declare v_result jsonb;
begin
  for n in 1..101 loop
    v_result := public.admit_foundation_knowledge_query(pg_temp.ws(1), '{}'::jsonb);
    if v_result->>'status' <> 'admitted' then return 'exhausted:' || n; end if;
    perform public.settle_foundation_knowledge_query((v_result->>'hold_id')::uuid, true);
  end loop;
  return 'admitted:101';
end;
$$;
select is(pg_temp.query_101(), 'admitted:101', 'an evaluation keeps the query meter it had without a row');
update public.foundation_billing_accounts set paddle_customer_id = 'ctm_' || repeat('a', 26)
  where workspace_key = pg_temp.ws(1);
select is(public.admit_foundation_knowledge_query(pg_temp.ws(1), '{}'::jsonb)->>'status', 'exhausted',
  'once Paddle identifies a buyer, the unplanned account is held to Free again');

select ok(not has_function_privilege('anon',
  'public.bootstrap_foundation_self_service_trial(uuid,text,text,text,text)', 'execute'), 'anon cannot bootstrap');
select ok(not has_function_privilege('authenticated',
  'public.bootstrap_foundation_self_service_trial(uuid,text,text,text,text)', 'execute'),
  'authenticated cannot bootstrap');
select ok(has_function_privilege('service_role',
  'public.bootstrap_foundation_self_service_trial(uuid,text,text,text,text)', 'execute'), 'service_role can');
select is((select count(*)::integer from public.foundation_credit_ledger
  where user_id in (pg_temp.uid(1), pg_temp.uid(2), pg_temp.uid(3))), 0, 'no credits were granted');

select * from finish();
rollback;
