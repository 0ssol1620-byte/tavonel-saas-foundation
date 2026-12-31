-- Warmup bug 6.2: a retry of an upload whose compute hold lapsed answered 503
-- COMPUTE_RESERVATION_RECEIPT_INVALID, for ever.
--
-- The hold lives 10 minutes and there is one row per document (document_id unique, 0009). The sweep
-- at the top of reserve_foundation_compute_v3 moves a lapsed one to 'expired' and returns its
-- credits; the lookup that follows then replayed that dead row as the answer. The admission beside
-- it has re-armed since 20261117160100; the hold never did.
--
-- reserve_foundation_compute_v3, replaced whole from 20261124000100. The only change: a row the
-- sweep expired, for an upload that was never confirmed, is re-armed in place -- and only after every
-- check a first reservation passes (grant, plan and balance, or trial). Everything else still replays
-- unchanged: a live hold, a settled / released / operator_review one, the expired hold of a confirmed
-- upload, and any hold an intake approval minted.
--
--   * Same row, same reservation_id, under the workspace lock; the admission row is locked before it
--     is read, so a confirmation cannot land between the check and the re-arm.
--   * The amounts are this call's, as for a first reservation: the fitted retry
--     (compute-reservation-fit.ts) may ask for less than the lapsed hold.
--   * The 0046 lifetime guard fires on insert only, so the re-arm applies the same sum itself,
--     leaving out the row it is replacing.
--   * The trial daily budget was charged when the row was last armed (created_at). On that same day
--     only an increase is charged; on a later day the whole hold is.
--
-- Rollback: supabase/drafts/rollback-20261231020000-compute-reservation-rearm.sql.
--
-- predecessor: public.reserve_foundation_compute_v3 20261124000100
-- predecessor-hash: public.reserve_foundation_compute_v3 3e910c5fa529ae2dd59da793723bf700080eef6c7b4b4b1c4121bf37aff4a28f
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
  v_trial_consumed bigint := 0;
  v_daily_total integer := 0;
  v_daily_charge integer;
  expires_at_value timestamptz;
  reservation_id_value uuid;
  v_payer uuid;
  v_source text;
  v_rearm boolean := false;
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

  select * into existing from public.foundation_compute_reservations where document_id = p_document_id for update;
  if found then
    if existing.workspace_key <> p_workspace_key or coalesce(existing.actor_user_id, existing.user_id) <> p_user_id then
      raise exception 'foundation_compute_idempotency_conflict';
    end if;
    -- Only the sweep's own expiry of a hold nothing was charged against.
    if existing.state = 'expired' and existing.reason_code = 'CAPABILITY_EXPIRED'
      and coalesce(existing.settled_credits, 0) = 0 then
      perform 1 from public.foundation_intake_admissions
        where workspace_key = p_workspace_key and document_id = p_document_id for update;
      v_rearm := not exists (
        select 1 from public.foundation_intake_admissions
         where workspace_key = p_workspace_key and document_id = p_document_id and confirmed_at is not null
      );
      -- An approval owns its holds. Nested: a database without the approval lineage has no table to plan against.
      if v_rearm and to_regclass('public.foundation_intake_approval_files') is not null then
        if exists (select 1 from public.foundation_intake_approval_files where document_id = p_document_id) then
          v_rearm := false;
        end if;
      end if;
    end if;
    if not v_rearm then
      if existing.reserved_credits <> p_reserved_credits or existing.maximum_credits <> p_maximum_credits then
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
  end if;

  -- Whose grant, account and trial this hold draws on: the workspace's payer for an active admin or
  -- member, the caller's own otherwise (unchanged). user_id records that payer, so every settlement,
  -- reversal and re-charge (which compare the account to user_id) treats a member's hold as the
  -- owner's; actor_user_id records who asked.
  v_payer := public.foundation_workspace_payer(p_workspace_key, p_user_id);

  select * into v_grant from public.foundation_account_access_grants
   where user_id = v_payer and active = true and billing_exempt = true;
  if found then
    v_source := 'owner';
  else
    select * into account from public.foundation_billing_accounts
      where workspace_key = p_workspace_key for update;
    if found and account.user_id = v_payer
      and account.access_plan in ('observer_access', 'studio_access')
      and account.subscription_status in ('active', 'trialing')
      and account.billing_hold = false then
      if account.credit_balance < p_reserved_credits then raise exception 'foundation_credits_required'; end if;
      v_source := 'paid';
    elsif found and account.billing_hold then
      raise exception 'foundation_billing_hold';
    end if;
  end if;

  if v_source is null then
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

    v_daily_charge := p_reserved_credits;
    if v_rearm then
      -- The 0046 guard's sum, without the row being replaced.
      perform pg_advisory_xact_lock(hashtextextended('foundation-trial-compute-user:' || p_user_id::text, 0));
      select coalesce(sum(
        case
          when state = 'released' then 0
          when state in ('settled', 'operator_review') then coalesce(settled_credits, reserved_credits)
          else reserved_credits
        end
      ), 0) into v_trial_consumed
        from public.foundation_compute_reservations
       where user_id = p_user_id and billing_source = 'trial' and reservation_id <> existing.reservation_id;
      if v_trial_consumed + p_reserved_credits > v_policy.page_limit * 4 then
        raise exception 'foundation_trial_page_limit_exceeded';
      end if;
      if existing.billing_source = 'trial' and existing.created_at::date = current_date then
        v_daily_charge := greatest(p_reserved_credits - existing.reserved_credits, 0);
      end if;
    end if;

    insert into public.foundation_trial_daily_budget (budget_day, reserved_standard_units)
    values (current_date, v_daily_charge)
    on conflict (budget_day) do update
      set reserved_standard_units = public.foundation_trial_daily_budget.reserved_standard_units + excluded.reserved_standard_units,
          updated_at = now()
    returning reserved_standard_units + observed_overage_units into v_daily_total;
    if v_daily_charge > 0 and v_daily_total > v_policy.daily_standard_unit_limit then
      raise exception 'foundation_trial_global_budget_exceeded';
    end if;
    v_source := 'trial';
  end if;

  expires_at_value := clock_timestamp() + interval '10 minutes';
  if v_rearm then
    -- A re-arm opens a new window, so created_at moves with expires_at (the 15-minute check, 0009).
    reservation_id_value := existing.reservation_id;
    update public.foundation_compute_reservations
       set state = 'reserved', settled_credits = null, settled_at = null, reason_code = null,
           user_id = v_payer, actor_user_id = p_user_id, billing_source = v_source,
           reserved_credits = p_reserved_credits, maximum_credits = p_maximum_credits,
           created_at = expires_at_value - interval '10 minutes', expires_at = expires_at_value,
           updated_at = now()
     where reservation_id = reservation_id_value and state = 'expired';
    if not found then raise exception 'foundation_compute_idempotency_conflict'; end if;
  else
    reservation_id_value := gen_random_uuid();
    insert into public.foundation_compute_reservations (
      reservation_id, workspace_key, document_id, user_id, reserved_credits,
      maximum_credits, expires_at, billing_source, actor_user_id
    ) values (
      reservation_id_value, p_workspace_key, p_document_id, v_payer,
      p_reserved_credits, p_maximum_credits, expires_at_value, v_source, p_user_id
    );
  end if;
  if v_source = 'paid' then
    update public.foundation_billing_accounts
      set credit_balance = credit_balance - p_reserved_credits, updated_at = now()
      where workspace_key = p_workspace_key;
  end if;
  return jsonb_build_object(
    'reservationId', reservation_id_value, 'documentId', p_document_id,
    'state', 'reserved', 'expiresAt', expires_at_value,
    'reservedCredits', p_reserved_credits, 'maximumCredits', p_maximum_credits,
    'billingSource', v_source, 'idempotentReplay', false
  );
end;
$$;

commit;
