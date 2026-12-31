-- Rollback of 20261231020000_compute_reservation_rearm.sql: reserve_foundation_compute_v3 as
-- 20261124000100_workspace_payer_for_members.sql left it. Re-armed rows are ordinary reserved rows
-- and need no data change.
begin;

create or replace function public.reserve_foundation_compute_v3(
  p_workspace_key text,
  p_document_id uuid,
  p_user_id uuid,
  p_reserved_credits integer,
  p_maximum_credits integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  account public.foundation_billing_accounts%rowtype;
  existing public.foundation_compute_reservations%rowtype;
  expired public.foundation_compute_reservations%rowtype;
  v_grant public.foundation_account_access_grants%rowtype;
  v_trial public.foundation_self_service_trials%rowtype;
  v_policy public.foundation_trial_policy%rowtype;
  v_trial_reserved bigint := 0;
  v_trial_settled bigint := 0;
  v_daily_total integer := 0;
  expires_at_value timestamptz;
  reservation_id_value uuid;
  v_payer uuid;
begin
  if p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
    or p_reserved_credits < 1 or p_reserved_credits > 60000
    or p_maximum_credits < p_reserved_credits or p_maximum_credits > 60000 then
    raise exception 'foundation_compute_reservation_invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('foundation-compute:' || p_workspace_key, 0));

  for expired in
    select * from public.foundation_compute_reservations
    where workspace_key = p_workspace_key and state = 'reserved' and expires_at <= clock_timestamp()
    for update
  loop
    if expired.billing_source = 'paid' then
      update public.foundation_billing_accounts
        set credit_balance = credit_balance + expired.reserved_credits, updated_at = now()
        where workspace_key = p_workspace_key;
    end if;
    update public.foundation_compute_reservations
      set state = 'expired', settled_credits = 0, settled_at = now(), updated_at = now(),
          reason_code = 'CAPABILITY_EXPIRED'
      where reservation_id = expired.reservation_id;
  end loop;

  select * into existing from public.foundation_compute_reservations where document_id = p_document_id;
  if found then
    if existing.workspace_key <> p_workspace_key or coalesce(existing.actor_user_id, existing.user_id) <> p_user_id
      or existing.reserved_credits <> p_reserved_credits
      or existing.maximum_credits <> p_maximum_credits then
      raise exception 'foundation_compute_idempotency_conflict';
    end if;
    return jsonb_build_object(
      'reservationId', existing.reservation_id,
      'documentId', existing.document_id,
      'state', existing.state,
      'expiresAt', existing.expires_at,
      'reservedCredits', existing.reserved_credits,
      'maximumCredits', existing.maximum_credits,
      'billingSource', existing.billing_source,
      'idempotentReplay', true
    );
  end if;

  -- Whose grant, account and trial this hold draws on: the workspace's payer for an active admin or
  -- member, the caller's own otherwise (unchanged). user_id records that payer, so every settlement,
  -- reversal and re-charge (which compare the account to user_id) treats a member's hold as the
  -- owner's; actor_user_id records who asked.
  v_payer := public.foundation_workspace_payer(p_workspace_key, p_user_id);

  select * into v_grant from public.foundation_account_access_grants
   where user_id = v_payer and active = true and billing_exempt = true;
  if found then
    expires_at_value := clock_timestamp() + interval '10 minutes';
    reservation_id_value := gen_random_uuid();
    insert into public.foundation_compute_reservations (
      reservation_id, workspace_key, document_id, user_id, reserved_credits,
      maximum_credits, expires_at, billing_source, actor_user_id
    ) values (
      reservation_id_value, p_workspace_key, p_document_id, v_payer,
      p_reserved_credits, p_maximum_credits, expires_at_value, 'owner', p_user_id
    );
    return jsonb_build_object(
      'reservationId', reservation_id_value, 'documentId', p_document_id,
      'state', 'reserved', 'expiresAt', expires_at_value,
      'reservedCredits', p_reserved_credits, 'maximumCredits', p_maximum_credits,
      'billingSource', 'owner', 'idempotentReplay', false
    );
  end if;

  select * into account from public.foundation_billing_accounts
    where workspace_key = p_workspace_key for update;
  if found and account.user_id = v_payer
    and account.access_plan in ('observer_access', 'studio_access')
    and account.subscription_status in ('active', 'trialing')
    and account.billing_hold = false then
    if account.credit_balance < p_reserved_credits then raise exception 'foundation_credits_required'; end if;
    expires_at_value := clock_timestamp() + interval '10 minutes';
    reservation_id_value := gen_random_uuid();
    insert into public.foundation_compute_reservations (
      reservation_id, workspace_key, document_id, user_id, reserved_credits,
      maximum_credits, expires_at, billing_source, actor_user_id
    ) values (
      reservation_id_value, p_workspace_key, p_document_id, v_payer,
      p_reserved_credits, p_maximum_credits, expires_at_value, 'paid', p_user_id
    );
    update public.foundation_billing_accounts
      set credit_balance = credit_balance - p_reserved_credits, updated_at = now()
      where workspace_key = p_workspace_key;
    return jsonb_build_object(
      'reservationId', reservation_id_value, 'documentId', p_document_id,
      'state', 'reserved', 'expiresAt', expires_at_value,
      'reservedCredits', p_reserved_credits, 'maximumCredits', p_maximum_credits,
      'billingSource', 'paid', 'idempotentReplay', false
    );
  elsif found and account.billing_hold then
    raise exception 'foundation_billing_hold';
  end if;

  -- A free evaluation is one person's (trial-ai-access.ts): a member never draws on the owner's.
  if v_payer <> p_user_id then raise exception 'foundation_subscription_required'; end if;

  select * into v_trial from public.foundation_self_service_trials
   where user_id = p_user_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_subscription_required'; end if;
  if v_trial.status <> 'trialing' or v_trial.expires_at <= clock_timestamp() then
    raise exception 'foundation_trial_not_active';
  end if;
  select * into v_policy from public.foundation_trial_policy where policy_key = 'default';
  if not found or v_policy.enabled = false then raise exception 'foundation_trial_disabled'; end if;

  select coalesce(sum(reserved_credits), 0) into v_trial_reserved
    from public.foundation_compute_reservations
   where user_id = p_user_id and billing_source = 'trial'
     and state = 'reserved' and expires_at > clock_timestamp();
  select coalesce(sum(settled_credits), 0) into v_trial_settled
    from public.foundation_compute_reservations
   where user_id = p_user_id and billing_source = 'trial'
     and state in ('settled', 'operator_review');
  if v_trial_reserved + v_trial_settled + p_reserved_credits > v_policy.page_limit * 4 then
    raise exception 'foundation_trial_page_limit_exceeded';
  end if;

  insert into public.foundation_trial_daily_budget (budget_day, reserved_standard_units)
  values (current_date, p_reserved_credits)
  on conflict (budget_day) do update
    set reserved_standard_units = public.foundation_trial_daily_budget.reserved_standard_units + excluded.reserved_standard_units,
        updated_at = now()
  returning reserved_standard_units + observed_overage_units into v_daily_total;
  if v_daily_total > v_policy.daily_standard_unit_limit then
    raise exception 'foundation_trial_global_budget_exceeded';
  end if;

  expires_at_value := clock_timestamp() + interval '10 minutes';
  reservation_id_value := gen_random_uuid();
  insert into public.foundation_compute_reservations (
    reservation_id, workspace_key, document_id, user_id, reserved_credits,
    maximum_credits, expires_at, billing_source, actor_user_id
  ) values (
    reservation_id_value, p_workspace_key, p_document_id, p_user_id,
    p_reserved_credits, p_maximum_credits, expires_at_value, 'trial', p_user_id
  );
  return jsonb_build_object(
    'reservationId', reservation_id_value, 'documentId', p_document_id,
    'state', 'reserved', 'expiresAt', expires_at_value,
    'reservedCredits', p_reserved_credits, 'maximumCredits', p_maximum_credits,
    'billingSource', 'trial', 'idempotentReplay', false
  );
end;
$$;

commit;
