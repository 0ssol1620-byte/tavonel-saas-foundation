-- WO-CEILING-2: the database admits a source up to the largest per-source ceiling any stage defines, 25 MiB.
--
-- DRAFT. Not applied by its author; it is applied later through the reviewed route (independent reviewer, then the
-- Supabase connector), after the hosted db-rehearsal has run supabase/tests/foundation_intake_ceiling.sql against it.
-- Ordering: after 20261130013000, the last migration in the repository when this was written; production's head and
-- whether 20261127060000 is applied there are UNKNOWN to the author, so the operator rebuilds the body below from
-- pg_get_functiondef on production before applying (docs/runbooks/RELEASE_ORDER.md, W2-D) and stops on any other difference.
--
-- Why. Intake's stage "1b" (shared/intakeCeiling.ts: 25 MiB, 80 pages) and stage 1 (25 MiB, 200 pages) are both 25 MiB
-- per source. The application route admits the ACTIVE stage's number, and the active stage stays 0 (5 MiB): this
-- migration changes no customer-visible behaviour on its own. It only stops the database from refusing, by name, a
-- source the code has already decided to admit.
--
-- APPLY IT LAST: after the measurement passes and the Worker and CDR run stage "1b", immediately before the constant
-- flip (docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md, release order). Not "early, to get it out of the way". Today the
-- database is a second fence at 5 MiB behind the application route; once this is applied the database admits 25 MiB
-- while the route still refuses above 5 MiB, so a future service-role caller, or an application regression, is no longer
-- caught at 5 MiB by the database. That gap is the price of a stage-independent database bound, and it is acceptable only
-- for the short interval between this migration and the flip. Until the constant flips the route refuses above 5 MiB
-- before any database call (nextjs/lib/processing-ceiling-stage1b.test.ts), the only caller of the RPC is the route, and
-- the RPC is service_role-only.
--
-- Atomic: the file is one transaction (begin/commit below, as every migration that redefines this function). The
-- constraint is dropped and re-added inside it, so there is no moment without a byte CHECK and a failure after the drop
-- leaves the old CHECK in place.
--
-- What changes (two statements, nothing else):
--   1. The CHECK on public.foundation_intake_admissions.requested_bytes (0051, named foundation_intake_within_processing_ceiling)
--      moves from "between 1 and 5242880" to "between 1 and 26214400".
--   2. reserve_foundation_intake_admission_unchecked: its two "> 5242880" refusals (the general one and the free
--      evaluation's) become "> 26214400". Every other line is the body 20261127060000 installed.
-- The wrapper reserve_foundation_intake_admission is NOT replaced: it carries the tombstone guard (RELEASE_ORDER.md,
-- W2-D) and calls this function by name. The approval-lineage functions (20261003120000) are not touched: that
-- lineage is off in production, and its byteLength pattern admits seven digits (see intake-ceiling-cross-tree.test.ts,
-- which fails if a ceiling above 9,999,999 bytes meets an enabled lineage).
--
-- Page ceilings are not a database concern: intake never decodes a document (intakeCeiling.ts rule 2).
-- Expand-type and idempotent: create or replace on an existing signature (owner, grants and comments kept).
-- Rollback: supabase/drafts/rollback-20261206010000-intake-ceiling-stage-1b.sql. It refuses to run while any admission
-- larger than 5 MiB exists, because the old CHECK could not be re-added over such a row.
-- predecessor-hash: public.reserve_foundation_intake_admission_unchecked 060e27f20ee0b739de458cc65a950db01664b65a7721a50a474eaf42ebac2b6d
-- predecessor: public.reserve_foundation_intake_admission_unchecked 20261127060000
begin;

alter table public.foundation_intake_admissions
  drop constraint if exists foundation_intake_within_processing_ceiling;
alter table public.foundation_intake_admissions
  add constraint foundation_intake_within_processing_ceiling
  check (requested_bytes between 1 and 26214400);

create or replace function public.reserve_foundation_intake_admission_unchecked(
  p_workspace_key text,
  p_document_id uuid,
  p_user_id uuid,
  p_object_key text,
  p_requested_bytes integer,
  p_declared_mime_type text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  existing public.foundation_intake_admissions%rowtype;
  v_rearm boolean := false;
  v_payer uuid;
  v_trial public.foundation_self_service_trials%rowtype;
  v_policy public.foundation_trial_policy%rowtype;
  v_owner boolean := false;
  v_paid boolean := false;
  v_is_trial boolean := false;
  minute_count integer;
  minute_bytes bigint;
  day_count integer;
  day_bytes bigint;
  trial_file_count integer;
  expires_at_value timestamptz;
  v_minute_count_limit integer := 20;
  v_minute_byte_limit bigint := 524288000; -- 500 MiB
  v_day_count_limit integer := 200;
  v_day_byte_limit bigint := 2147483648; -- 2 GiB
begin
  if p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,32}$'
    or p_object_key <> ('quarantine/' || p_workspace_key || '/' || p_document_id::text || '/source')
    or p_requested_bytes < 1
    or char_length(p_declared_mime_type) < 3 or char_length(p_declared_mime_type) > 160 then
    raise exception 'foundation_intake_admission_invalid';
  end if;
  -- The processing ceiling, not an application preference. Admitting more than the CDR worker and
  -- the rasterizer will read is not a larger limit, it is a refusal the customer cannot see.
  -- 25 MiB: the largest per-source ceiling any stage defines (shared/intakeCeiling.ts, stages 1 and 1b). The
  -- application route enforces the ACTIVE stage; this is the database's backstop, not a second opinion on it.
  if p_requested_bytes > 26214400 then -- 25 MiB
    raise exception 'foundation_intake_file_too_large';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('foundation-intake:' || p_workspace_key, 0));

  select * into existing from public.foundation_intake_admissions
  where workspace_key = p_workspace_key and document_id = p_document_id for update;
  if found then
    if existing.user_id <> p_user_id or existing.object_key <> p_object_key
      or existing.declared_mime_type <> p_declared_mime_type then
      raise exception 'foundation_intake_idempotency_conflict';
    end if;
    if existing.confirmed_at is not null then
      return jsonb_build_object('documentId', existing.document_id, 'objectKey', existing.object_key,
        'expiresAt', existing.expires_at, 'idempotentReplay', true, 'confirmed', true);
    end if;
    if existing.expires_at > clock_timestamp() then
      return jsonb_build_object('documentId', existing.document_id, 'objectKey', existing.object_key,
        'expiresAt', existing.expires_at, 'idempotentReplay', false, 'confirmed', false);
    end if;
    -- Expired and unconfirmed: re-armed below, only after every check a first reservation passes.
    -- It is the candidate, counted once: the counts below skip it (neither confirmed nor live).
    v_rearm := true;
  end if;

  -- The workspace payer's grant and plan for an active admin or member, the caller's own otherwise
  -- (unchanged). The admission row keeps the uploader in user_id.
  v_payer := public.foundation_workspace_payer(p_workspace_key, p_user_id);

  select exists(
    select 1 from public.foundation_account_access_grants
     where user_id = v_payer and active = true and trial_exempt = true
  ) into v_owner;

  -- An active paid plan is this workspace's entitlement, whatever trial row it also carries. Every
  -- trial that converts keeps its row ('converted', 0045) and every lapsed one keeps 'expired', so
  -- reading the trial first refused every paying customer who had ever evaluated. The paid test is
  -- the one billingProductDecision (nextjs/lib/billing-product-access.ts) and
  -- reserve_foundation_compute_v3 (0045) already apply. Without it the trial branch below is
  -- unchanged: an expired or converted trial and no plan is still refused.
  if not v_owner then
    select exists(
      select 1 from public.foundation_billing_accounts a
       where a.workspace_key = p_workspace_key and a.user_id = v_payer
         and a.billing_hold = false
         and a.access_plan in ('observer_access', 'studio_access')
         and a.subscription_status in ('active', 'trialing')
         and (a.subscription_cancel_at is null or a.subscription_cancel_at > clock_timestamp())
    ) into v_paid;
  end if;

  if not v_owner and not v_paid then
    -- A free evaluation is one person's: a member never draws on the owner's, nor uploads unpaid.
    if v_payer <> p_user_id then raise exception 'foundation_subscription_required'; end if;
    select * into v_trial from public.foundation_self_service_trials
     where user_id = p_user_id and workspace_key = p_workspace_key for update;
    if found then
      v_is_trial := true;
      if v_trial.status <> 'trialing' or v_trial.expires_at <= clock_timestamp() then
        raise exception 'foundation_trial_not_active';
      end if;
      -- Free evaluation is bounded independently, and never above the processing ceiling. The
      -- guard above already refuses everything this one would; it stays so the trial bound is
      -- still stated here if the two numbers ever diverge again.
      if p_requested_bytes > 26214400 then -- min(50 MiB trial bound, 25 MiB largest processing ceiling)
        raise exception 'foundation_trial_file_too_large';
      end if;
      select * into v_policy from public.foundation_trial_policy where policy_key = 'default';
      select count(*) into trial_file_count
        from public.foundation_intake_admissions
       where workspace_key = p_workspace_key
         and (confirmed_at is not null or expires_at > clock_timestamp());
      if trial_file_count >= v_policy.file_limit then
        raise exception 'foundation_trial_file_limit_exceeded';
      end if;
      -- Trial already has a three-file / fifty-page contract; keep transfer velocity modest too.
      v_minute_count_limit := 5;
      v_minute_byte_limit := 104857600; -- 100 MiB
      v_day_count_limit := 10;
      v_day_byte_limit := 157286400; -- 150 MiB
    end if;
  end if;

  select count(*), coalesce(sum(requested_bytes), 0) into minute_count, minute_bytes
  from public.foundation_intake_admissions
  where workspace_key = p_workspace_key and created_at >= clock_timestamp() - interval '1 minute'
    and (confirmed_at is not null or expires_at > clock_timestamp());
  if minute_count >= v_minute_count_limit or minute_bytes + p_requested_bytes > v_minute_byte_limit then
    raise exception 'foundation_intake_rate_limited';
  end if;

  select count(*), coalesce(sum(requested_bytes), 0) into day_count, day_bytes
  from public.foundation_intake_admissions
  where workspace_key = p_workspace_key and created_at >= clock_timestamp() - interval '24 hours'
    and (confirmed_at is not null or expires_at > clock_timestamp());
  if day_count >= v_day_count_limit or day_bytes + p_requested_bytes > v_day_byte_limit then
    raise exception 'foundation_intake_daily_quota_exceeded';
  end if;

  expires_at_value := clock_timestamp() + interval '10 minutes';
  if v_rearm then
    -- A re-arm opens a new window, so created_at moves with expires_at: the table's check
    -- (expires_at <= created_at + 15 minutes, 0008) cannot hold for an expired row otherwise.
    update public.foundation_intake_admissions
    set requested_bytes = p_requested_bytes, created_at = expires_at_value - interval '10 minutes',
      expires_at = expires_at_value,
      -- A refused upload retried is a request again, never a confirmable refusal.
      state = case when existing.state = 'rejected' then 'requested'::public.foundation_intake_state
                   else existing.state end
    where workspace_key = p_workspace_key and document_id = p_document_id
    returning * into existing;
    return jsonb_build_object('documentId', existing.document_id, 'objectKey', existing.object_key,
      'expiresAt', existing.expires_at, 'idempotentReplay', false, 'confirmed', false);
  end if;
  insert into public.foundation_intake_admissions (
    workspace_key, document_id, user_id, object_key, requested_bytes, declared_mime_type, expires_at
  ) values (
    p_workspace_key, p_document_id, p_user_id, p_object_key, p_requested_bytes, p_declared_mime_type, expires_at_value
  );
  return jsonb_build_object('documentId', p_document_id, 'objectKey', p_object_key,
    'expiresAt', expires_at_value, 'idempotentReplay', false, 'confirmed', false,
    'intakeClass', case when v_is_trial then 'trial' when v_owner then 'owner' else 'paid' end);
end;
$$;

commit;
