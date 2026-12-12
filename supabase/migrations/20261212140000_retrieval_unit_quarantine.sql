-- Retrieval unit quarantine (BACKLOG #23, option B).
--
-- predecessor-hash: public.search_foundation_retrieval_units_lexical 7a532bf377ad91a3fb5036d6748aca6f2289a5a6b1e9b4b244967e002e788372
-- predecessor-hash: public.search_foundation_retrieval_units_dense 6087ecc666c4647117733468a109b538043f3d17445d719c6eff8cc632552240
--
-- Option A (answer-synthesis isolation) stops an instruction-like window from being copied
-- into a composed answer, but the contaminated unit is still a retrieval candidate on every
-- surface that reads units: lexical search, dense search, structure seeding, and final
-- hydration for search_world / ask_world. This migration adds the data-level lever: an
-- operator can quarantine one deterministic unit_id so candidate generation excludes it
-- everywhere, without deleting or editing the stored evidence. Quarantine is reversible
-- (clearing restores the unit) and every set/clear is recorded in an append-only event log.
--
-- The registry is deliberately NOT a column on foundation_retrieval_units and has no
-- foreign key to it. Units are derived rows (0020): a recompile deletes and regenerates
-- them, and unit_id is deterministic (stableId over collection, view type, discriminator),
-- so a quarantine keyed by (workspace_key, unit_id) survives recompilation and reapplies
-- to the regenerated unit. A column on the unit row would be wiped by the very recompile
-- an operator might run while investigating, silently un-quarantining the unit.
--
-- Security posture matches 0023/0052: RLS on, no grants to public/anon/authenticated,
-- security-definer RPCs with an empty search_path granted to service_role only. The app
-- reads the active set through PostgREST as service_role (select only); writes go through
-- the two RPCs so the registry row and its audit event land in one transaction and no
-- caller can write one without the other. There is no customer-facing path to either RPC:
-- the only application caller is the shared-secret internal operator route.
--
-- Sequencing: apply this migration BEFORE deploying the code that reads the registry
-- (docs/runbooks/RELEASE_ORDER.md, migrations first). The store fails closed when the
-- registry read fails, so deploying the reader first would fail retrieval rather than
-- silently serve quarantined units.
begin;

create table public.foundation_retrieval_unit_quarantines (
  quarantine_id uuid primary key default gen_random_uuid(),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  unit_id text not null check (unit_id ~ '^retrieval-unit-[a-f0-9]{32}$'),
  reason text not null check (char_length(reason) between 1 and 500),
  quarantined_by text not null check (char_length(quarantined_by) between 1 and 200),
  quarantined_at timestamptz not null default now(),
  cleared_by text check (cleared_by is null or char_length(cleared_by) between 1 and 200),
  cleared_at timestamptz,
  clear_reason text check (clear_reason is null or char_length(clear_reason) between 1 and 500),
  check ((cleared_at is null) = (cleared_by is null)),
  check (cleared_at is null or cleared_at >= quarantined_at)
);

-- At most one ACTIVE quarantine per unit. Cleared rows stay as history, so a unit can be
-- quarantined, cleared, and quarantined again without losing the earlier record.
create unique index foundation_retrieval_unit_quarantines_active_idx
  on public.foundation_retrieval_unit_quarantines (workspace_key, unit_id)
  where cleared_at is null;

create table public.foundation_retrieval_unit_quarantine_events (
  event_id uuid primary key default gen_random_uuid(),
  quarantine_id uuid not null references public.foundation_retrieval_unit_quarantines (quarantine_id) on delete restrict,
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  unit_id text not null check (unit_id ~ '^retrieval-unit-[a-f0-9]{32}$'),
  action text not null check (action in ('quarantined', 'cleared')),
  actor text not null check (char_length(actor) between 1 and 200),
  reason text not null check (char_length(reason) between 1 and 500),
  created_at timestamptz not null default now()
);
create index foundation_retrieval_unit_quarantine_events_unit_idx
  on public.foundation_retrieval_unit_quarantine_events (workspace_key, unit_id, created_at);

alter table public.foundation_retrieval_unit_quarantines enable row level security;
alter table public.foundation_retrieval_unit_quarantine_events enable row level security;

revoke all on public.foundation_retrieval_unit_quarantines,
  public.foundation_retrieval_unit_quarantine_events
  from public, anon, authenticated;

-- Read-only for the application. Writes happen only inside the security-definer RPCs
-- below, which is what makes the audit event inseparable from the state change; the
-- event table is append-only in practice because no role the app holds can update or
-- delete from it.
grant select on public.foundation_retrieval_unit_quarantines to service_role;
grant select on public.foundation_retrieval_unit_quarantine_events to service_role;

-- Quarantine one unit. Idempotent: quarantining an already-quarantined unit returns the
-- existing row with already_active = true and writes no second event, so an operator (or
-- a retry) can re-issue the command safely.
create or replace function public.quarantine_foundation_retrieval_unit(
  p_workspace_key text,
  p_unit_id text,
  p_reason text,
  p_actor text
)
returns table (quarantine_id uuid, already_active boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'retrieval_unit_quarantine_requires_scope';
  end if;
  if p_unit_id is null or p_unit_id !~ '^retrieval-unit-[a-f0-9]{32}$' then
    raise exception 'retrieval_unit_quarantine_requires_unit';
  end if;
  if p_reason is null or char_length(p_reason) < 1 or char_length(p_reason) > 500 then
    raise exception 'retrieval_unit_quarantine_requires_reason';
  end if;
  if p_actor is null or char_length(p_actor) < 1 or char_length(p_actor) > 200 then
    raise exception 'retrieval_unit_quarantine_requires_actor';
  end if;

  select q.quarantine_id into v_id
  from public.foundation_retrieval_unit_quarantines q
  where q.workspace_key = p_workspace_key
    and q.unit_id = p_unit_id
    and q.cleared_at is null;

  if v_id is not null then
    return query select v_id, true;
    return;
  end if;

  begin
    insert into public.foundation_retrieval_unit_quarantines
      (workspace_key, unit_id, reason, quarantined_by)
    values (p_workspace_key, p_unit_id, p_reason, p_actor)
    returning foundation_retrieval_unit_quarantines.quarantine_id into v_id;
  exception when unique_violation then
    -- A concurrent quarantine won the partial unique index; report it as already active
    -- rather than failing the operator command.
    select q.quarantine_id into v_id
    from public.foundation_retrieval_unit_quarantines q
    where q.workspace_key = p_workspace_key
      and q.unit_id = p_unit_id
      and q.cleared_at is null;
    return query select v_id, true;
    return;
  end;

  insert into public.foundation_retrieval_unit_quarantine_events
    (quarantine_id, workspace_key, unit_id, action, actor, reason)
  values (v_id, p_workspace_key, p_unit_id, 'quarantined', p_actor, p_reason);

  return query select v_id, false;
end;
$$;

-- Clear the active quarantine for one unit, restoring it to retrieval. Idempotent:
-- clearing a unit with no active quarantine returns already_cleared = true and writes no
-- event. The registry row is kept (cleared_by/at/reason filled in), never deleted.
create or replace function public.clear_foundation_retrieval_unit_quarantine(
  p_workspace_key text,
  p_unit_id text,
  p_reason text,
  p_actor text
)
returns table (quarantine_id uuid, already_cleared boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'retrieval_unit_quarantine_requires_scope';
  end if;
  if p_unit_id is null or p_unit_id !~ '^retrieval-unit-[a-f0-9]{32}$' then
    raise exception 'retrieval_unit_quarantine_requires_unit';
  end if;
  if p_reason is null or char_length(p_reason) < 1 or char_length(p_reason) > 500 then
    raise exception 'retrieval_unit_quarantine_requires_reason';
  end if;
  if p_actor is null or char_length(p_actor) < 1 or char_length(p_actor) > 200 then
    raise exception 'retrieval_unit_quarantine_requires_actor';
  end if;

  select q.quarantine_id into v_id
  from public.foundation_retrieval_unit_quarantines q
  where q.workspace_key = p_workspace_key
    and q.unit_id = p_unit_id
    and q.cleared_at is null
  for update;

  if v_id is null then
    return query select null::uuid, true;
    return;
  end if;

  update public.foundation_retrieval_unit_quarantines
  set cleared_by = p_actor, cleared_at = now(), clear_reason = p_reason
  where foundation_retrieval_unit_quarantines.quarantine_id = v_id;

  insert into public.foundation_retrieval_unit_quarantine_events
    (quarantine_id, workspace_key, unit_id, action, actor, reason)
  values (v_id, p_workspace_key, p_unit_id, 'cleared', p_actor, p_reason);

  return query select v_id, false;
end;
$$;

-- Candidate generation excludes actively quarantined units in the database, not only in
-- the application: lexical and dense are the two paths that choose candidates, and a
-- caller that bypassed the store's final filter would still never see the unit ranked.
-- Bodies are 0023 (lexical) and 0052 (dense, operator-qualified) plus the NOT EXISTS.
create or replace function public.search_foundation_retrieval_units_lexical(
  p_workspace_key text,
  p_compile_run_id text,
  p_query_tokens text[],
  p_limit integer
)
returns table (unit_id text, rank real)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tsquery text;
  v_safe_tokens text[];
begin
  if p_workspace_key is null or p_compile_run_id is null then
    raise exception 'retrieval_lexical_search_requires_scope';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'retrieval_lexical_search_limit_out_of_bounds';
  end if;

  select array_agg(distinct token)
    into v_safe_tokens
  from unnest(coalesce(p_query_tokens, array[]::text[])) as token
  where token ~ '^[[:alnum:]]+$' or token ~ '^\w+$';

  if v_safe_tokens is null or cardinality(v_safe_tokens) = 0 then
    raise exception 'retrieval_lexical_search_requires_safe_token';
  end if;

  select string_agg(quote_literal(token), ' | ')
    into v_tsquery
  from unnest(v_safe_tokens) as token;

  return query
  select u.unit_id,
         ts_rank_cd(u.search_vector, to_tsquery('simple', v_tsquery)) as rank
  from public.foundation_retrieval_units u
  where u.workspace_key = p_workspace_key
    and u.compile_run_id = p_compile_run_id
    and u.search_vector @@ to_tsquery('simple', v_tsquery)
    and not exists (
      select 1
      from public.foundation_retrieval_unit_quarantines q
      where q.workspace_key = u.workspace_key
        and q.unit_id = u.unit_id
        and q.cleared_at is null
    )
  order by rank desc, u.unit_id asc
  limit p_limit;
end;
$$;

create or replace function public.search_foundation_retrieval_units_dense(
  p_workspace_key text,
  p_compile_run_id text,
  p_retrieval_profile_id text,
  p_query_embedding double precision[],
  p_metric text,
  p_limit integer
)
returns table (unit_id text, distance double precision)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_query public.vector;
  v_dimension integer;
  v_stored_dimension integer;
begin
  if p_workspace_key is null or p_compile_run_id is null or p_retrieval_profile_id is null then
    raise exception 'retrieval_dense_search_requires_scope';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'retrieval_dense_search_limit_out_of_bounds';
  end if;
  if p_metric is null or p_metric not in ('cosine', 'l2', 'inner_product') then
    raise exception 'retrieval_dense_search_unknown_metric';
  end if;
  if p_query_embedding is null then
    raise exception 'retrieval_dense_search_requires_embedding';
  end if;

  v_dimension := cardinality(p_query_embedding);
  if v_dimension < 1 or v_dimension > 8192 then
    raise exception 'retrieval_dense_search_dimension_out_of_bounds';
  end if;

  select e.dimension into v_stored_dimension
  from public.foundation_retrieval_embeddings e
  where e.workspace_key = p_workspace_key
    and e.retrieval_profile_id = p_retrieval_profile_id
  limit 1;

  if v_stored_dimension is null then
    return;
  end if;

  if v_stored_dimension <> v_dimension then
    raise exception 'retrieval_dense_search_dimension_mismatch: stored % vs query %',
      v_stored_dimension, v_dimension;
  end if;

  v_query := p_query_embedding::public.vector;

  if p_metric = 'cosine' then
    return query
    select fe.unit_id, (fe.embedding operator(public.<=>) v_query)::double precision as distance
    from public.foundation_retrieval_embeddings fe
    join public.foundation_retrieval_units fu
      on fu.workspace_key = fe.workspace_key and fu.unit_id = fe.unit_id
    where fe.workspace_key = p_workspace_key
      and fe.retrieval_profile_id = p_retrieval_profile_id
      and fu.compile_run_id = p_compile_run_id
      and not exists (
        select 1
        from public.foundation_retrieval_unit_quarantines q
        where q.workspace_key = fe.workspace_key
          and q.unit_id = fe.unit_id
          and q.cleared_at is null
      )
    order by distance asc, fe.unit_id asc
    limit p_limit;
  elsif p_metric = 'l2' then
    return query
    select fe.unit_id, (fe.embedding operator(public.<->) v_query)::double precision as distance
    from public.foundation_retrieval_embeddings fe
    join public.foundation_retrieval_units fu
      on fu.workspace_key = fe.workspace_key and fu.unit_id = fe.unit_id
    where fe.workspace_key = p_workspace_key
      and fe.retrieval_profile_id = p_retrieval_profile_id
      and fu.compile_run_id = p_compile_run_id
      and not exists (
        select 1
        from public.foundation_retrieval_unit_quarantines q
        where q.workspace_key = fe.workspace_key
          and q.unit_id = fe.unit_id
          and q.cleared_at is null
      )
    order by distance asc, fe.unit_id asc
    limit p_limit;
  else
    return query
    select fe.unit_id, (fe.embedding operator(public.<#>) v_query)::double precision as distance
    from public.foundation_retrieval_embeddings fe
    join public.foundation_retrieval_units fu
      on fu.workspace_key = fe.workspace_key and fu.unit_id = fe.unit_id
    where fe.workspace_key = p_workspace_key
      and fe.retrieval_profile_id = p_retrieval_profile_id
      and fu.compile_run_id = p_compile_run_id
      and not exists (
        select 1
        from public.foundation_retrieval_unit_quarantines q
        where q.workspace_key = fe.workspace_key
          and q.unit_id = fe.unit_id
          and q.cleared_at is null
      )
    order by distance asc, fe.unit_id asc
    limit p_limit;
  end if;
end;
$$;

revoke all on function public.quarantine_foundation_retrieval_unit(text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.clear_foundation_retrieval_unit_quarantine(text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.search_foundation_retrieval_units_lexical(text, text, text[], integer)
  from public, anon, authenticated;
revoke all on function public.search_foundation_retrieval_units_dense(text, text, text, double precision[], text, integer)
  from public, anon, authenticated;

grant execute on function public.quarantine_foundation_retrieval_unit(text, text, text, text)
  to service_role;
grant execute on function public.clear_foundation_retrieval_unit_quarantine(text, text, text, text)
  to service_role;
grant execute on function public.search_foundation_retrieval_units_lexical(text, text, text[], integer)
  to service_role;
grant execute on function public.search_foundation_retrieval_units_dense(text, text, text, double precision[], text, integer)
  to service_role;

commit;
