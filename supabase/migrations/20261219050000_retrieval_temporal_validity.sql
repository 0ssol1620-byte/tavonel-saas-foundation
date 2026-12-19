-- Retrieval temporal validity (research patch 2A/2B/2C, 2026-12-19). FILE ONLY in this
-- commit: not applied. Apply before deploying code that reads valid_from / valid_to on
-- foundation_retrieval_units or calls record_foundation_compiled_claim.
--
-- Two halves of one valid-time contract:
--
--   1. valid_from / valid_to on foundation_retrieval_units carry the half-open interval
--      [valid_from, valid_to) at UTC day granularity (NULL = unbounded on that side),
--      matching nextjs/lib/temporal-validity.ts. The retrieval pipeline uses it to prefix
--      reranker input with [Date: ...], apply the bounded multiplicative temporal boost
--      ([0.81, 1.21]) and pack the reader context chronologically. Units without dates
--      are untouched.
--
--   2. foundation_compiled_claims is the bitemporal claim ledger and
--      record_foundation_compiled_claim is its writer: the scoped atomic valid_to CTE
--      from Mem0 #4956 / PR #7301. Recording a new functional claim closes any older
--      open claim for the same (workspace, collection, world, subject, canonical
--      predicate) at the new valid_from and inserts the new claim in one statement.
--      The Graphiti #1728 over-invalidation guard is the functional-predicate gate plus
--      the strict scope: non-functional predicates are never closed, claims in another
--      world/subject/predicate are never touched, and a valid_from that is not later
--      than the open claim cannot close it (no "born retired" rows).
--
-- Security posture matches 20261212140000: RLS on, no grants to public/anon/authenticated,
-- security-definer RPC with an empty search_path granted to service_role only. The app
-- may select from the ledger; every write goes through the RPC.
begin;

alter table public.foundation_retrieval_units
  add column valid_from date,
  add column valid_to date;

alter table public.foundation_retrieval_units
  add constraint foundation_retrieval_units_validity_order
  check (valid_from is null or valid_to is null or valid_to > valid_from);

comment on column public.foundation_retrieval_units.valid_from is
  'First day (UTC calendar date) the unit text is true; NULL = unbounded before.';
comment on column public.foundation_retrieval_units.valid_to is
  'First day the unit text is no longer true (half-open interval); NULL = still open.';

create index foundation_retrieval_units_validity_idx
  on public.foundation_retrieval_units (workspace_key, compile_run_id, valid_from, valid_to);

create table public.foundation_compiled_claims (
  claim_id uuid primary key default gen_random_uuid(),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  world_id text not null check (char_length(world_id) between 1 and 256),
  subject_stable_id text not null check (char_length(subject_stable_id) between 1 and 200),
  canonical_predicate text not null check (char_length(canonical_predicate) between 1 and 200),
  object_value text not null check (char_length(object_value) between 1 and 4000),
  is_functional_predicate boolean not null default false,
  valid_from date not null,
  valid_to date,
  expired_at timestamptz,
  source_version_id text not null check (source_version_id ~ '^[a-f0-9]{64}$'),
  page_number1 integer check (page_number1 is null or page_number1 >= 1),
  bbox1000 integer[] check (bbox1000 is null or cardinality(bbox1000) = 4),
  created_at timestamptz not null default now(),
  check (valid_to is null or valid_to > valid_from),
  check ((valid_to is null) = (expired_at is null))
);

-- Supports the scoped closure predicate (the partial predicate columns come first) and
-- as-of reads of a subject/predicate timeline.
create index foundation_compiled_claims_scope_idx
  on public.foundation_compiled_claims
  (workspace_key, collection_id, world_id, subject_stable_id, canonical_predicate, valid_from);

comment on table public.foundation_compiled_claims is
  'Bitemporal claim ledger: valid-time [valid_from, valid_to) plus transaction-time expired_at.';

alter table public.foundation_compiled_claims enable row level security;

revoke all on public.foundation_compiled_claims from public, anon, authenticated;
grant select on public.foundation_compiled_claims to service_role;

-- Scoped atomic valid_to closure + insert. Returns the inserted claim id and the ids of
-- the open claims closed by this call (empty when nothing matched).
create or replace function public.record_foundation_compiled_claim(
  p_workspace_key text,
  p_collection_id text,
  p_world_id text,
  p_subject_stable_id text,
  p_canonical_predicate text,
  p_object_value text,
  p_is_functional_predicate boolean,
  p_valid_from date,
  p_source_version_id text,
  p_page_number1 integer default null,
  p_bbox1000 integer[] default null
)
returns table (claim_id uuid, closed_claim_ids uuid[])
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'compiled_claim_requires_workspace_scope';
  end if;
  if p_collection_id is null or p_collection_id !~ '^collection-[a-f0-9]{32}$' then
    raise exception 'compiled_claim_requires_collection_scope';
  end if;
  if p_world_id is null or char_length(p_world_id) < 1 or char_length(p_world_id) > 256 then
    raise exception 'compiled_claim_requires_world';
  end if;
  if p_subject_stable_id is null or char_length(p_subject_stable_id) < 1 or char_length(p_subject_stable_id) > 200 then
    raise exception 'compiled_claim_requires_subject';
  end if;
  if p_canonical_predicate is null or char_length(p_canonical_predicate) < 1 or char_length(p_canonical_predicate) > 200 then
    raise exception 'compiled_claim_requires_predicate';
  end if;
  if p_object_value is null or char_length(p_object_value) < 1 or char_length(p_object_value) > 4000 then
    raise exception 'compiled_claim_requires_object';
  end if;
  if p_is_functional_predicate is null then
    raise exception 'compiled_claim_requires_functional_flag';
  end if;
  if p_valid_from is null then
    raise exception 'compiled_claim_requires_valid_from';
  end if;
  if p_source_version_id is null or p_source_version_id !~ '^[a-f0-9]{64}$' then
    raise exception 'compiled_claim_requires_source_version';
  end if;
  if p_page_number1 is not null and p_page_number1 < 1 then
    raise exception 'compiled_claim_page_out_of_bounds';
  end if;
  if p_bbox1000 is not null and cardinality(p_bbox1000) <> 4 then
    raise exception 'compiled_claim_bbox_out_of_bounds';
  end if;

  return query
  with invalidated as (
    update public.foundation_compiled_claims as c
    set valid_to = p_valid_from,
        expired_at = now()
    where c.workspace_key = p_workspace_key
      and c.collection_id = p_collection_id
      and c.world_id = p_world_id
      and c.subject_stable_id = p_subject_stable_id
      and c.canonical_predicate = p_canonical_predicate
      and p_is_functional_predicate = true
      and c.is_functional_predicate = true
      and c.valid_to is null
      and c.valid_from < p_valid_from
    returning c.claim_id
  ),
  inserted as (
    insert into public.foundation_compiled_claims as c (
      workspace_key, collection_id, world_id, subject_stable_id, canonical_predicate,
      object_value, is_functional_predicate, valid_from, valid_to, expired_at,
      source_version_id, page_number1, bbox1000
    ) values (
      p_workspace_key, p_collection_id, p_world_id, p_subject_stable_id, p_canonical_predicate,
      p_object_value, p_is_functional_predicate, p_valid_from, null, null,
      p_source_version_id, p_page_number1, p_bbox1000
    )
    returning c.claim_id
  )
  select inserted.claim_id,
         coalesce((select array_agg(invalidated.claim_id) from invalidated), '{}'::uuid[])
  from inserted;
end;
$$;

revoke all on function public.record_foundation_compiled_claim(
  text, text, text, text, text, text, boolean, date, text, integer, integer[]
) from public, anon, authenticated;

grant execute on function public.record_foundation_compiled_claim(
  text, text, text, text, text, text, boolean, date, text, integer, integer[]
) to service_role;

commit;
