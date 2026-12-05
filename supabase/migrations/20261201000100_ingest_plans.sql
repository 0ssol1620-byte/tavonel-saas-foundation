-- WO-CN-06 (Connect: the ingest plan store and the single-use approval; design 4.3, 6.2, 6.3; threat T-7, T-11, T-12, T-24).
--
-- A plan is what a Bridge scanned and sorted: opaque item ids with type, size, a page claim and a route, and nothing else -- no file name,
-- no path, no content. The server prices it (lib/connect/plan-quote.ts), keeps the quote it issued (the digest and its own clock), and a
-- person approves what they were shown. The approval is the one step that spends, and it is single use:
--
--   consume_foundation_ingest_quote  in ONE transaction -- the grant row `for update`, the plan row `for update`, the issued digest
--       compared (compare-and-set on the plan, plus a primary key on the digest in foundation_ingest_quote_consumptions), the grant's
--       envelope checked and its used_* counters raised, the plan moved to `approved` with the approval and the per-route consents
--       kept on it. A second confirmation of the same quote finds the digest consumed or the plan no longer `proposed` and refuses
--       (ingest_quote_consumed). A revoke and an approval serialise on the grant row: whichever commits first decides, both orders.
--
-- Lock order everywhere is grant first, then plan (create and store take the grant `for share`, so a revoke waits for them and they
-- see a revoke), the same order revoke_foundation_source_grant takes.
--
-- Tables (RLS on, deny-all restrictive policy, no table grant): foundation_ingest_plans, foundation_ingest_quote_consumptions.
-- Functions (security definer, search_path '', service_role only): create / read / list / store_quote / consume / withdraw (two).
-- Expand-only: new tables and functions; foundation_source_grants (20261201000000) is read and its used_* counters are written only here.
-- Reversed by supabase/drafts/rollback-20261201000100-ingest-plans.sql.
begin;

create table public.foundation_ingest_plans (
  plan_id uuid primary key default gen_random_uuid(),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  user_id uuid not null references auth.users(id) on delete restrict,
  grant_id uuid not null references public.foundation_source_grants(grant_id) on delete restrict,
  client_key text not null check (client_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  state text not null default 'draft' check (state in ('draft', 'proposed', 'approved', 'transferring', 'paused', 'complete', 'withdrawn', 'expired')),
  -- {items:[{itemId,mime,bytes,claimedPages,claimedBasis,route,skipReason,folderOrder}], localEngineInstalled}. Metadata only.
  plan jsonb not null check (pg_catalog.jsonb_typeof(plan) = 'object' and pg_catalog.octet_length(plan::text) <= 524288),
  manifest_digest text not null check (manifest_digest ~ '^sha256:[a-f0-9]{64}$'),
  item_count integer not null check (item_count between 1 and 1000),
  cloud_item_count integer not null check (cloud_item_count between 0 and 128 and cloud_item_count <= item_count),
  order_by text not null default 'smaller_first' check (order_by in ('smaller_first', 'folder_order')),
  -- What the person agreed to when this quote was issued (the digest binds it). Null until the person has been quoted.
  consents jsonb check (consents is null or (pg_catalog.jsonb_typeof(consents) = 'object' and pg_catalog.octet_length(consents::text) <= 1024)),
  -- The issued record: the quote's digest and the server's own clock at issue. Never read back from the quote itself.
  issued_digest text check (issued_digest is null or issued_digest ~ '^sha256:[a-f0-9]{64}$'),
  issued_at_ms bigint check (issued_at_ms is null or issued_at_ms > 0),
  pricing_fingerprint text check (pricing_fingerprint is null or pg_catalog.char_length(pricing_fingerprint) between 8 and 128),
  quote jsonb check (quote is null or (pg_catalog.jsonb_typeof(quote) = 'object' and pg_catalog.octet_length(quote::text) <= 1048576)),
  approval jsonb check (approval is null or (pg_catalog.jsonb_typeof(approval) = 'object' and pg_catalog.octet_length(approval::text) <= 65536)),
  approved_by uuid references auth.users(id) on delete restrict,
  approved_at timestamptz,
  approved_files integer not null default 0 check (approved_files >= 0),
  approved_bytes bigint not null default 0 check (approved_bytes >= 0),
  approved_credits integer not null default 0 check (approved_credits >= 0),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  expires_at timestamptz not null default pg_catalog.clock_timestamp() + interval '24 hours',
  unique (grant_id, client_key),
  check (expires_at > created_at),
  check ((issued_digest is null) = (issued_at_ms is null) and (issued_digest is null) = (quote is null)),
  check ((state in ('approved', 'transferring', 'paused', 'complete')) = (approved_at is not null and approval is not null and approved_by is not null))
);
create index foundation_ingest_plans_owner_idx on public.foundation_ingest_plans (workspace_key, user_id, created_at desc);
create index foundation_ingest_plans_open_idx on public.foundation_ingest_plans (user_id) where state in ('draft', 'proposed');
create index foundation_ingest_plans_grant_idx on public.foundation_ingest_plans (grant_id, state);

-- The single-use contract as a key: one row per digest ever approved, kept after the plan row moves on or a re-quote replaces it.
create table public.foundation_ingest_quote_consumptions (
  digest text primary key check (digest ~ '^sha256:[a-f0-9]{64}$'),
  plan_id uuid not null references public.foundation_ingest_plans(plan_id) on delete restrict,
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  consumed_at timestamptz not null default pg_catalog.clock_timestamp()
);

do $$
declare
  v_table text;
begin
  foreach v_table in array array['foundation_ingest_plans', 'foundation_ingest_quote_consumptions'] loop
    execute 'alter table public.' || v_table || ' enable row level security';
    execute 'revoke all on public.' || v_table || ' from public, anon, authenticated, service_role';
    execute 'create policy ' || v_table || '_no_client_access on public.' || v_table
      || ' as restrictive for all to anon, authenticated using (false) with check (false)';
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.create_foundation_ingest_plan(
  p_workspace_key text, p_grant_id uuid, p_client_key text, p_plan jsonb, p_manifest_digest text,
  p_item_count integer, p_cloud_item_count integer, p_order text, p_open_limit integer)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_grant public.foundation_source_grants%rowtype;
  v_member public.foundation_workspace_members%rowtype;
  v_row public.foundation_ingest_plans%rowtype;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' or p_grant_id is null
    or p_client_key is null or p_client_key !~ '^[A-Za-z0-9._:-]{8,128}$'
    or p_plan is null or pg_catalog.jsonb_typeof(p_plan) <> 'object'
    or p_manifest_digest is null or p_manifest_digest !~ '^sha256:[a-f0-9]{64}$'
    or p_item_count is null or p_item_count not between 1 and 1000
    or p_cloud_item_count is null or p_cloud_item_count not between 0 and 128 or p_cloud_item_count > p_item_count
    or p_order is null or p_order not in ('smaller_first', 'folder_order')
    or p_open_limit is null or p_open_limit not between 1 and 1000 then
    raise exception 'ingest_plan_request_invalid';
  end if;
  -- Grant first, for share: a revoke waits for this insert and a later insert sees the revoke.
  select * into v_grant from public.foundation_source_grants where grant_id = p_grant_id and workspace_key = p_workspace_key for share;
  if not found or v_grant.revoked_at is not null or v_grant.valid_until <= pg_catalog.clock_timestamp() then
    raise exception 'source_grant_not_live';
  end if;
  select * into v_member from public.foundation_workspace_members where workspace_key = v_grant.workspace_key and user_id = v_grant.user_id;
  if not found or v_member.state <> 'active' or v_member.role not in ('owner', 'admin') or v_member.authorization_revision <> v_grant.authorization_revision then
    raise exception 'source_grant_not_live';
  end if;
  -- The same client key under one grant is the same plan (a replay answers with it); under another grant it is another plan (T-24).
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ingest_plan:' || p_grant_id::text || ':' || p_client_key, 0));
  select * into v_row from public.foundation_ingest_plans where grant_id = p_grant_id and client_key = p_client_key;
  if found then
    if v_row.manifest_digest <> p_manifest_digest then
      raise exception 'ingest_plan_idempotency_conflict';
    end if;
    return pg_catalog.jsonb_build_object('planId', v_row.plan_id, 'state', v_row.state, 'created', false);
  end if;
  if (select pg_catalog.count(*) from public.foundation_ingest_plans
       where user_id = v_grant.user_id and state in ('draft', 'proposed') and expires_at > pg_catalog.clock_timestamp()) >= p_open_limit then
    raise exception 'ingest_plan_limit';
  end if;
  insert into public.foundation_ingest_plans (workspace_key, user_id, grant_id, client_key, plan, manifest_digest, item_count, cloud_item_count, order_by)
    values (p_workspace_key, v_grant.user_id, p_grant_id, p_client_key, p_plan, p_manifest_digest, p_item_count, p_cloud_item_count, p_order)
    returning * into v_row;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, p_grant_id, 'plan_created', null, pg_catalog.jsonb_build_object('items', p_item_count, 'cloudItems', p_cloud_item_count));
  return pg_catalog.jsonb_build_object('planId', v_row.plan_id, 'state', v_row.state, 'created', true);
end; $$;

-- One plan, scoped to a workspace, and to a grant when the Bridge asks (p_grant_id) or to the whole workspace when the web asks (null; the
-- route has already required an owner or an administrator). Anything else answers null, as an absent id does.
create function public.read_foundation_ingest_plan(p_workspace_key text, p_plan_id uuid, p_grant_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_row public.foundation_ingest_plans%rowtype;
  v_grant public.foundation_source_grants%rowtype;
begin
  if p_workspace_key is null or p_plan_id is null then
    raise exception 'ingest_plan_request_invalid';
  end if;
  select * into v_row from public.foundation_ingest_plans
    where plan_id = p_plan_id and workspace_key = p_workspace_key and (p_grant_id is null or grant_id = p_grant_id);
  if not found then
    return null;
  end if;
  select * into v_grant from public.foundation_source_grants where grant_id = v_row.grant_id;
  return pg_catalog.jsonb_build_object(
    'grant', pg_catalog.jsonb_build_object(
      'live', v_grant.revoked_at is null and v_grant.valid_until > pg_catalog.clock_timestamp(), 'routePolicy', v_grant.route_policy,
      'actions', v_grant.actions, 'maxFiles', v_grant.max_files, 'usedFiles', v_grant.used_files, 'maxCredits', v_grant.max_credits,
      'maxCreditsPerPlan', v_grant.max_credits_per_plan, 'usedCredits', v_grant.used_credits, 'shareWithAgent', v_grant.share_with_agent),
    'planId', v_row.plan_id, 'grantId', v_row.grant_id, 'state', v_row.state, 'expired', v_row.expires_at <= pg_catalog.clock_timestamp(),
    'plan', v_row.plan, 'manifestDigest', v_row.manifest_digest, 'itemCount', v_row.item_count, 'cloudItemCount', v_row.cloud_item_count,
    'order', v_row.order_by, 'consents', v_row.consents, 'issuedDigest', v_row.issued_digest, 'issuedAtMs', v_row.issued_at_ms,
    'pricingFingerprint', v_row.pricing_fingerprint, 'quote', v_row.quote, 'approval', v_row.approval,
    'approvedFiles', v_row.approved_files, 'approvedBytes', v_row.approved_bytes, 'approvedCredits', v_row.approved_credits,
    'createdAt', v_row.created_at, 'expiresAt', v_row.expires_at, 'approvedAt', v_row.approved_at);
end; $$;

create function public.list_foundation_ingest_plans(p_workspace_key text, p_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_limit is null or p_limit not between 1 and 101 then
    raise exception 'ingest_plan_request_invalid';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'planId', r.plan_id, 'grantId', r.grant_id, 'deviceLabel', r.device_label, 'state', r.state,
        'expired', r.expires_at <= pg_catalog.clock_timestamp(), 'itemCount', r.item_count, 'cloudItemCount', r.cloud_item_count,
        'quoted', r.issued_digest is not null, 'createdAt', r.created_at, 'expiresAt', r.expires_at, 'approvedAt', r.approved_at)
        order by r.created_at desc, r.plan_id desc)
      from (
        select p.*, g.device_label from public.foundation_ingest_plans p join public.foundation_source_grants g on g.grant_id = p.grant_id
         where p.workspace_key = p_workspace_key order by p.created_at desc, p.plan_id desc limit p_limit
      ) r), '[]'::jsonb);
end; $$;

-- Keeps the quote the server issued. Only a plan still open (draft or proposed, not expired) on a live grant takes one; a re-quote
-- replaces the issued record, so an earlier digest is no longer the one that can be approved.
create function public.store_foundation_ingest_quote(
  p_workspace_key text, p_plan_id uuid, p_consents jsonb, p_order text, p_issued_digest text, p_issued_at_ms bigint,
  p_pricing_fingerprint text, p_quote jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_grant_id uuid;
  v_grant public.foundation_source_grants%rowtype;
  v_row public.foundation_ingest_plans%rowtype;
begin
  if p_workspace_key is null or p_plan_id is null or p_consents is null or pg_catalog.jsonb_typeof(p_consents) <> 'object'
    or p_order is null or p_order not in ('smaller_first', 'folder_order')
    or p_issued_digest is null or p_issued_digest !~ '^sha256:[a-f0-9]{64}$' or p_issued_at_ms is null or p_issued_at_ms <= 0
    or p_pricing_fingerprint is null or pg_catalog.char_length(p_pricing_fingerprint) not between 8 and 128
    or p_quote is null or pg_catalog.jsonb_typeof(p_quote) <> 'object' then
    raise exception 'ingest_plan_request_invalid';
  end if;
  select grant_id into v_grant_id from public.foundation_ingest_plans where plan_id = p_plan_id and workspace_key = p_workspace_key;
  if not found then
    raise exception 'ingest_plan_not_found';
  end if;
  select * into v_grant from public.foundation_source_grants where grant_id = v_grant_id for share;
  if v_grant.revoked_at is not null or v_grant.valid_until <= pg_catalog.clock_timestamp() then
    raise exception 'source_grant_not_live';
  end if;
  select * into v_row from public.foundation_ingest_plans where plan_id = p_plan_id for update;
  if v_row.state not in ('draft', 'proposed') or v_row.expires_at <= pg_catalog.clock_timestamp() then
    raise exception 'ingest_plan_not_open';
  end if;
  update public.foundation_ingest_plans
    set state = 'proposed', consents = p_consents, order_by = p_order, issued_digest = p_issued_digest, issued_at_ms = p_issued_at_ms,
        pricing_fingerprint = p_pricing_fingerprint, quote = p_quote, updated_at = pg_catalog.clock_timestamp()
    where plan_id = p_plan_id;
  return pg_catalog.jsonb_build_object('planId', p_plan_id, 'state', 'proposed');
end; $$;

-- The approval, once. p_expected_digest is the issued digest the caller verified; p_approval carries the approved and held item ids,
-- the per-route consent records and the proposal id when one was used. Counts are the cloud-route items approved: local items cost nothing.
create function public.consume_foundation_ingest_quote(
  p_workspace_key text, p_plan_id uuid, p_expected_digest text, p_actor_user_id uuid, p_authorization_revision bigint,
  p_approval jsonb, p_files integer, p_bytes bigint, p_credits integer)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_grant_id uuid;
  v_grant public.foundation_source_grants%rowtype;
  v_row public.foundation_ingest_plans%rowtype;
  v_actor public.foundation_workspace_members%rowtype;
  v_owner public.foundation_workspace_members%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_inserted integer;
begin
  if p_workspace_key is null or p_plan_id is null or p_expected_digest is null or p_expected_digest !~ '^sha256:[a-f0-9]{64}$'
    or p_actor_user_id is null or p_authorization_revision is null
    or p_approval is null or pg_catalog.jsonb_typeof(p_approval) <> 'object'
    or p_files is null or p_files < 1 or p_files > 128 or p_bytes is null or p_bytes < 0 or p_credits is null or p_credits < 0 then
    raise exception 'ingest_plan_request_invalid';
  end if;
  select grant_id into v_grant_id from public.foundation_ingest_plans where plan_id = p_plan_id and workspace_key = p_workspace_key;
  if not found then
    raise exception 'ingest_plan_not_found';
  end if;
  -- The grant row, for update: a revoke, another approval and this one serialise here. Then the plan row.
  select * into v_grant from public.foundation_source_grants where grant_id = v_grant_id for update;
  select * into v_row from public.foundation_ingest_plans where plan_id = p_plan_id for update;
  if v_grant.revoked_at is not null or v_grant.valid_until <= v_now then
    raise exception 'source_grant_not_live';
  end if;
  select * into v_owner from public.foundation_workspace_members where workspace_key = v_grant.workspace_key and user_id = v_grant.user_id;
  if not found or v_owner.state <> 'active' or v_owner.role not in ('owner', 'admin') or v_owner.authorization_revision <> v_grant.authorization_revision then
    raise exception 'source_grant_not_live';
  end if;
  -- The person approving is an owner or administrator of this workspace at the revision they were authorised at.
  select * into v_actor from public.foundation_workspace_members where workspace_key = p_workspace_key and user_id = p_actor_user_id;
  if not found or v_actor.state <> 'active' or v_actor.role not in ('owner', 'admin') or v_actor.authorization_revision <> p_authorization_revision then
    raise exception 'api_key_authorization_changed';
  end if;
  if v_grant.route_policy <> 'cloud_allowed' or not ('upload_for_processing' = any(v_grant.actions)) then
    raise exception 'source_grant_not_cloud';
  end if;
  if v_row.state in ('approved', 'transferring', 'paused', 'complete') then
    -- Approved already (a replay or a second confirmation): nothing is spent and nothing changes.
    raise exception 'ingest_quote_consumed';
  end if;
  if v_row.state <> 'proposed' then
    raise exception 'ingest_plan_not_open';
  end if;
  if v_row.expires_at <= v_now then
    raise exception 'ingest_plan_not_open';
  end if;
  if v_row.issued_digest is distinct from p_expected_digest then
    raise exception 'ingest_quote_stale';
  end if;
  -- The envelope: this grant's files, bytes and credits, and the per-plan credit cap. The table CHECK is the second line.
  if p_credits > v_grant.max_credits_per_plan
    or v_grant.used_files + p_files > v_grant.max_files
    or v_grant.used_total_bytes + p_bytes > v_grant.max_total_bytes
    or v_grant.used_credits + p_credits > v_grant.max_credits then
    raise exception 'envelope_exceeded';
  end if;
  insert into public.foundation_ingest_quote_consumptions (digest, plan_id, workspace_key) values (p_expected_digest, p_plan_id, p_workspace_key)
    on conflict (digest) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    raise exception 'ingest_quote_consumed';
  end if;
  update public.foundation_source_grants
    set used_files = used_files + p_files, used_total_bytes = used_total_bytes + p_bytes, used_credits = used_credits + p_credits
    where grant_id = v_grant_id;
  update public.foundation_ingest_plans
    set state = 'approved', approval = p_approval, approved_by = p_actor_user_id, approved_at = v_now,
        approved_files = p_files, approved_bytes = p_bytes, approved_credits = p_credits, updated_at = v_now
    where plan_id = p_plan_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, v_grant_id, 'plan_approved', p_actor_user_id,
      pg_catalog.jsonb_build_object('files', p_files, 'credits', p_credits, 'textVersion', p_approval->>'textVersion'));
  return pg_catalog.jsonb_build_object('planId', p_plan_id, 'state', 'approved', 'approvedFiles', p_files, 'approvedBytes', p_bytes, 'approvedCredits', p_credits);
end; $$;

-- Plans that never reached an approval end with their grant. An approved plan is history and stays as it is.
create function public.withdraw_foundation_ingest_plans_of_grant(p_workspace_key text, p_grant_id uuid)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '10s' as $$
declare
  v_n integer;
begin
  if p_workspace_key is null or p_grant_id is null then
    raise exception 'ingest_plan_request_invalid';
  end if;
  update public.foundation_ingest_plans set state = 'withdrawn', updated_at = pg_catalog.clock_timestamp()
    where workspace_key = p_workspace_key and grant_id = p_grant_id and state in ('draft', 'proposed');
  get diagnostics v_n = row_count;
  return pg_catalog.jsonb_build_object('withdrawn', v_n);
end; $$;

create function public.withdraw_all_foundation_ingest_plans()
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare
  v_n integer;
begin
  update public.foundation_ingest_plans set state = 'withdrawn', updated_at = pg_catalog.clock_timestamp() where state in ('draft', 'proposed');
  get diagnostics v_n = row_count;
  return pg_catalog.jsonb_build_object('withdrawn', v_n);
end; $$;

-- What approved plans have already promised out of the workspace's allowance and nothing has reserved yet. The allowance a quote is made against
-- is the balance minus this, so a second plan cannot be shown credits the first one has been approved for (review r1). Plans that are
-- transferring or paused are counted too: counting a credit twice understates the allowance, which is the safe direction.
create function public.foundation_ingest_plan_commitments(p_workspace_key text)
returns jsonb language plpgsql stable security definer set search_path = '' set statement_timeout = '5s' as $$
declare
  v_credits bigint;
  v_plans integer;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'ingest_plan_request_invalid';
  end if;
  select coalesce(sum(approved_credits), 0)::bigint, count(*)::integer into v_credits, v_plans
    from public.foundation_ingest_plans where workspace_key = p_workspace_key and state in ('approved', 'transferring', 'paused');
  return pg_catalog.jsonb_build_object('credits', v_credits, 'plans', v_plans);
end; $$;

do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.create_foundation_ingest_plan(text, uuid, text, jsonb, text, integer, integer, text, integer)',
    'public.read_foundation_ingest_plan(text, uuid, uuid)',
    'public.list_foundation_ingest_plans(text, integer)',
    'public.store_foundation_ingest_quote(text, uuid, jsonb, text, text, bigint, text, jsonb)',
    'public.consume_foundation_ingest_quote(text, uuid, text, uuid, bigint, jsonb, integer, bigint, integer)',
    'public.withdraw_foundation_ingest_plans_of_grant(text, uuid)',
    'public.withdraw_all_foundation_ingest_plans()',
    'public.foundation_ingest_plan_commitments(text)'
  ] loop
    execute 'revoke all on function ' || v_fn || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function ' || v_fn || ' to service_role';
  end loop;
end $$;

commit;
