-- Rollback for migration 20261227210000_trial_billing_account_placeholder.
--
-- Not a migration: run by hand, as one transaction. Restores the three function bodies of 0045 (bootstrap)
-- and 20261127070000 (query and storage meters). It brings the 23503 back for NEW trials.
-- Backfilled and bootstrapped account rows are kept: compute reservations reference them. With the older
-- meters those trial rows are held to Free's allowance (100 KQU a month, 1 GB).
\set ON_ERROR_STOP on
begin;

create or replace function public.bootstrap_foundation_self_service_trial(
  p_user_id uuid,
  p_workspace_key text,
  p_device_hash text,
  p_ip_prefix_hash text,
  p_provider text
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_policy public.foundation_trial_policy%rowtype;
  v_grant public.foundation_account_access_grants%rowtype;
  v_account public.foundation_billing_accounts%rowtype;
  v_trial public.foundation_self_service_trials%rowtype;
  v_user_created_at timestamptz;
  v_device_other_users integer := 0;
  v_ip_fresh_users integer := 0;
  v_now timestamptz := clock_timestamp();
begin
  if p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
    or p_device_hash !~ '^hmac256:[a-f0-9]{64}$'
    or p_ip_prefix_hash !~ '^hmac256:[a-f0-9]{64}$'
    or p_provider <> 'google' then
    raise exception 'foundation_trial_bootstrap_invalid';
  end if;

  select * into v_grant from public.foundation_account_access_grants
   where user_id = p_user_id and active = true;
  if found then
    return jsonb_build_object(
      'status', 'owner', 'accessPlan', v_grant.access_plan,
      'billingExempt', v_grant.billing_exempt, 'trialExempt', v_grant.trial_exempt
    );
  end if;

  select * into v_account from public.foundation_billing_accounts
   where workspace_key = p_workspace_key and user_id = p_user_id;
  if found and v_account.billing_hold = false
    and v_account.access_plan in ('observer_access', 'studio_access')
    and v_account.subscription_status in ('active', 'trialing') then
    update public.foundation_self_service_trials
       set status = 'converted', ended_reason = 'PAID_ACCESS_ACTIVE', updated_at = v_now
     where user_id = p_user_id and status = 'trialing';
    return jsonb_build_object('status', 'paid', 'accessPlan', v_account.access_plan);
  end if;

  select * into v_policy from public.foundation_trial_policy where policy_key = 'default';
  if not found or v_policy.enabled = false then
    return jsonb_build_object('status', 'denied', 'code', 'TRIAL_DISABLED');
  end if;

  select created_at into v_user_created_at from auth.users where id = p_user_id;
  if not found then raise exception 'foundation_trial_user_not_found'; end if;

  -- Lock shared risk keys in one fixed order so concurrent signups behind the same NAT cannot
  -- all observe a pre-limit count and grant themselves simultaneously.
  perform pg_advisory_xact_lock(hashtextextended('foundation-trial-ip:' || p_ip_prefix_hash, 0));
  perform pg_advisory_xact_lock(hashtextextended('foundation-trial-device:' || p_device_hash, 0));
  perform pg_advisory_xact_lock(hashtextextended('foundation-trial-user:' || p_user_id::text, 0));

  select * into v_trial from public.foundation_self_service_trials where user_id = p_user_id for update;
  if found then
    if v_trial.status = 'trialing' and v_trial.expires_at <= v_now then
      update public.foundation_self_service_trials
         set status = 'expired', ended_reason = 'TRIAL_TIME_EXPIRED', updated_at = v_now
       where user_id = p_user_id;
      v_trial.status := 'expired';
    end if;
    insert into public.foundation_trial_risk_events (
      user_id, workspace_key, device_hash, ip_prefix_hash, provider, decision, reason_code
    ) values (
      p_user_id, p_workspace_key, p_device_hash, p_ip_prefix_hash, p_provider,
      case when v_trial.status = 'trialing' then 'allow' else 'deny' end,
      case when v_trial.status = 'trialing' then 'EXISTING_TRIAL' else 'TRIAL_NOT_ACTIVE' end
    );
    if v_trial.status = 'trialing' then
      return jsonb_build_object(
        'status', 'trial', 'accessPlan', 'observer_access', 'expiresAt', v_trial.expires_at,
        'fileLimit', v_policy.file_limit, 'pageLimit', v_policy.page_limit,
        'worldLimit', v_policy.world_limit
      );
    end if;
    return jsonb_build_object('status', 'denied', 'code', 'TRIAL_NOT_ACTIVE');
  end if;

  select count(distinct user_id) into v_device_other_users
    from public.foundation_trial_risk_events
   where device_hash = p_device_hash
     and user_id <> p_user_id
     and decision = 'allow'
     and observed_at >= v_now - make_interval(days => v_policy.device_reuse_window_days);
  if v_device_other_users > 0 then
    insert into public.foundation_trial_risk_events (
      user_id, workspace_key, device_hash, ip_prefix_hash, provider, decision, reason_code
    ) values (p_user_id, p_workspace_key, p_device_hash, p_ip_prefix_hash, p_provider,
      'deny', 'DEVICE_ALREADY_USED_FOR_TRIAL');
    return jsonb_build_object('status', 'denied', 'code', 'TRIAL_DEVICE_ALREADY_USED');
  end if;

  select count(distinct e.user_id) into v_ip_fresh_users
    from public.foundation_trial_risk_events e
    join auth.users u on u.id = e.user_id
   where e.ip_prefix_hash = p_ip_prefix_hash
     and e.decision = 'allow'
     and e.observed_at >= v_now - interval '24 hours'
     and u.created_at >= v_now - interval '7 days';
  if v_user_created_at >= v_now - interval '7 days'
    and v_ip_fresh_users >= v_policy.ip_fresh_account_velocity_limit then
    insert into public.foundation_trial_risk_events (
      user_id, workspace_key, device_hash, ip_prefix_hash, provider, decision, reason_code
    ) values (p_user_id, p_workspace_key, p_device_hash, p_ip_prefix_hash, p_provider,
      'review', 'FRESH_ACCOUNT_IP_VELOCITY');
    return jsonb_build_object('status', 'denied', 'code', 'TRIAL_REVIEW_REQUIRED');
  end if;

  insert into public.foundation_self_service_trials (
    user_id, workspace_key, status, started_at, expires_at
  ) values (
    p_user_id, p_workspace_key, 'trialing', v_now,
    v_now + make_interval(days => v_policy.trial_days)
  ) returning * into v_trial;

  insert into public.foundation_trial_risk_events (
    user_id, workspace_key, device_hash, ip_prefix_hash, provider, decision, reason_code
  ) values (p_user_id, p_workspace_key, p_device_hash, p_ip_prefix_hash, p_provider,
    'allow', 'NEW_TRIAL_GRANTED');

  return jsonb_build_object(
    'status', 'trial', 'accessPlan', 'observer_access', 'expiresAt', v_trial.expires_at,
    'fileLimit', v_policy.file_limit, 'pageLimit', v_policy.page_limit,
    'worldLimit', v_policy.world_limit
  );
end;
$$;

create or replace function public.admit_foundation_knowledge_query(p_workspace_key text, p_limits jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_window timestamptz := pg_catalog.date_trunc('month', v_now, 'UTC');
  v_used integer;
  v_held integer;
  v_hold uuid;
  v_plan text;
  v_entry numeric;
  v_limit integer;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'knowledge_query_meter_contract_invalid';
  end if;

  insert into public.foundation_knowledge_query_windows (workspace_key, window_started_at)
    values (p_workspace_key, v_window)
    on conflict do nothing;
  -- The lock every admission and settlement of this window queues on.
  select used_units into v_used from public.foundation_knowledge_query_windows
    where workspace_key = p_workspace_key and window_started_at = v_window
    for update;

  -- Whose plan governs: the workspace's, read under that lock. Null counts without a cap.
  v_plan := public.foundation_workspace_capped_plan(p_workspace_key);
  if v_plan is not null then
    -- Nested, not one AND: SQL does not promise to skip the cast of a non-number.
    if pg_catalog.jsonb_typeof(p_limits) = 'object' and pg_catalog.jsonb_typeof(p_limits -> v_plan) = 'number' then
      v_entry := (p_limits ->> v_plan)::numeric;
      if v_entry = pg_catalog.trunc(v_entry) and v_entry between 1 and 2147483647 then
        v_limit := v_entry::integer;
      end if;
    end if;
    if v_limit is null then
      raise exception 'knowledge_query_meter_contract_invalid';
    end if;
  elsif exists (
    -- A billing account no plan was ever projected into, with no operator grant on its holder or an active owner:
    -- Free's allowance (20261127070000).
    select 1 from public.foundation_billing_accounts a
     where a.workspace_key = p_workspace_key and a.access_plan is null
       and not exists (select 1 from public.foundation_account_access_grants g where g.user_id = a.user_id and g.active)
  ) and not exists (
    select 1 from public.foundation_workspace_members m
      join public.foundation_account_access_grants g on g.user_id = m.user_id and g.active
     where m.workspace_key = p_workspace_key and m.role = 'owner' and m.state = 'active'
  ) then
    v_limit := 100;
  end if;

  -- Holds no settlement will ever claim (expired a day ago) are dropped; they never counted.
  delete from public.foundation_knowledge_query_holds
    where workspace_key = p_workspace_key and expires_at < v_now - interval '1 day';
  select pg_catalog.count(*)::integer into v_held from public.foundation_knowledge_query_holds
    where workspace_key = p_workspace_key and window_started_at = v_window and expires_at > v_now;

  if v_limit is not null and v_used + v_held >= v_limit then
    return pg_catalog.jsonb_build_object('status', 'exhausted');
  end if;

  insert into public.foundation_knowledge_query_holds (workspace_key, window_started_at, expires_at)
    values (p_workspace_key, v_window, v_now + interval '5 minutes')
    returning hold_id into v_hold;
  return pg_catalog.jsonb_build_object('status', 'admitted', 'hold_id', v_hold);
end;
$$;

create or replace function public.reserve_foundation_intake_admission(
  p_workspace_key text, p_document_id uuid, p_user_id uuid, p_object_key text,
  p_requested_bytes integer, p_declared_mime_type text, p_storage_limits jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_plan_code text;
  v_entry numeric;
  v_limit bigint;
  v_retained bigint;
  v_replay boolean;
  v_result jsonb;
begin
  -- The same lock the inner function takes first; re-entrant within this transaction.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation-intake:' || p_workspace_key, 0));
  if exists (select 1 from public.source_deletion_tombstones t
              where t.workspace_key = p_workspace_key and t.document_id = p_document_id) then
    raise exception 'foundation_intake_source_deleted';
  end if;
  v_plan_code := public.foundation_workspace_capped_plan(p_workspace_key);
  if v_plan_code is not null then
    -- Only a whole, non-negative JSON number is an allowance; anything else is a missing one, not a
    -- cast error. Typed first, cast after: SQL does not promise to skip the cast of a non-number.
    if pg_catalog.jsonb_typeof(p_storage_limits) = 'object'
      and pg_catalog.jsonb_typeof(p_storage_limits -> v_plan_code) = 'number' then
      v_entry := (p_storage_limits ->> v_plan_code)::numeric;
      if v_entry = pg_catalog.trunc(v_entry) and v_entry between 0 and 9223372036854775807 then
        v_limit := v_entry::bigint;
      end if;
    end if;
    if v_limit is null then
      raise exception 'foundation_storage_limit_missing';
    end if;
  elsif exists (
    -- A billing account no plan was ever projected into, with no operator grant on its holder or an active owner:
    -- Free's allowance (20261127070000).
    select 1 from public.foundation_billing_accounts a
     where a.workspace_key = p_workspace_key and a.access_plan is null
       and not exists (select 1 from public.foundation_account_access_grants g where g.user_id = a.user_id and g.active)
  ) and not exists (
    select 1 from public.foundation_workspace_members m
      join public.foundation_account_access_grants g on g.user_id = m.user_id and g.active
     where m.workspace_key = p_workspace_key and m.role = 'owner' and m.state = 'active'
  ) then
    v_limit := 1000000000;
  end if;
  -- A replay of a live or confirmed admission is answered by the inner function and not checked again.
  v_replay := exists (select 1 from public.foundation_intake_admissions a
                       where a.workspace_key = p_workspace_key and a.document_id = p_document_id
                         and (a.confirmed_at is not null or a.expires_at > pg_catalog.clock_timestamp()));
  v_result := public.reserve_foundation_intake_admission_unchecked(p_workspace_key, p_document_id, p_user_id,
    p_object_key, p_requested_bytes, p_declared_mime_type);
  if v_limit is not null and not v_replay then
    -- ponytail: sums the workspace's admissions on every capped admission; keep a running total if this shows up in latency.
    -- The row just written (or re-armed) is live, so it is in the sum.
    select coalesce(pg_catalog.sum(a.requested_bytes), 0) into v_retained
      from public.foundation_intake_admissions a
     where a.workspace_key = p_workspace_key
       and (a.confirmed_at is not null or a.expires_at > pg_catalog.clock_timestamp())
       and not exists (select 1 from public.source_deletion_tombstones t
                        where t.workspace_key = a.workspace_key and t.document_id = a.document_id)
       and not exists (select 1 from public.connector_document_bindings b
                         join public.source_deletion_tombstones t
                           on t.workspace_key = b.workspace_key and t.source_id = b.source_id
                        where b.workspace_key = a.workspace_key and b.document_id = a.document_id);
    if v_retained > v_limit then
      raise exception 'foundation_storage_allowance_exhausted';
    end if;
  end if;
  return v_result;
end;
$$;

commit;
