-- Native text source anchors (docs/adr/ADR-native-text-source-anchors.md §5). FILE ONLY in this
-- commit: not applied. Apply BEFORE NATIVE_TEXT_INPUTS_LIVE is turned on (docs/runbooks/RELEASE_ORDER.md,
-- migrations first). Until then no application write names these objects: persistRetrievalUnits sends
-- source_anchor only for a run that holds a native text unit, and no code reads the column yet.
--
-- Purely additive: one nullable column and one check on each of two tables, and one NEW function.
-- Nothing is dropped, retyped or replaced, and no row is rewritten.
--
--   * PDF evidence keeps page_number1 / bbox1000 and leaves source_anchor null, so a row has one
--     source of truth. Native text evidence has source_anchor and neither of them.
--   * record_foundation_compiled_claim keeps its signature and body. An anchored claim is written by
--     record_foundation_compiled_claim_with_anchor: a distinct name, because a defaulted parameter on
--     the existing one would leave PostgREST with an ambiguous overload.
--   * The check reads the kind through coalesce: an object with no "kind" makes `->> 'kind' in (...)`
--     null, and a check constraint passes on null.
begin;

alter table public.foundation_retrieval_units
  add column source_anchor jsonb;

alter table public.foundation_retrieval_units
  add constraint foundation_retrieval_units_source_anchor_check
  check (source_anchor is null
    or (jsonb_typeof(source_anchor) = 'object'
      and coalesce(source_anchor ->> 'kind', '') in ('text_lines', 'table_rows', 'json_pointer')
      and page_number1 is null and bbox1000 is null));

comment on column public.foundation_retrieval_units.source_anchor is
  'Where native text evidence sits (text_lines, table_rows or json_pointer); NULL for page evidence.';

alter table public.foundation_compiled_claims
  add column source_anchor jsonb;

alter table public.foundation_compiled_claims
  add constraint foundation_compiled_claims_source_anchor_check
  check (source_anchor is null
    or (jsonb_typeof(source_anchor) = 'object'
      and coalesce(source_anchor ->> 'kind', '') in ('text_lines', 'table_rows', 'json_pointer')
      and page_number1 is null and bbox1000 is null));

comment on column public.foundation_compiled_claims.source_anchor is
  'Where native text evidence sits; NULL for page evidence.';

-- The same scoped closure and insert as record_foundation_compiled_claim, for a claim that has an
-- anchor instead of a page and a box.
create function public.record_foundation_compiled_claim_with_anchor(
  p_workspace_key text,
  p_collection_id text,
  p_world_id text,
  p_subject_stable_id text,
  p_canonical_predicate text,
  p_object_value text,
  p_is_functional_predicate boolean,
  p_valid_from date,
  p_source_version_id text,
  p_source_anchor jsonb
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
  -- The table check holds the shape; a missing anchor is refused here so a claim is never unlocated.
  if p_source_anchor is null or jsonb_typeof(p_source_anchor) <> 'object' then
    raise exception 'compiled_claim_requires_source_anchor';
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
      source_version_id, source_anchor
    ) values (
      p_workspace_key, p_collection_id, p_world_id, p_subject_stable_id, p_canonical_predicate,
      p_object_value, p_is_functional_predicate, p_valid_from, null, null,
      p_source_version_id, p_source_anchor
    )
    returning c.claim_id
  )
  select inserted.claim_id,
         coalesce((select array_agg(invalidated.claim_id) from invalidated), '{}'::uuid[])
  from inserted;
end;
$$;

revoke all on function public.record_foundation_compiled_claim_with_anchor(
  text, text, text, text, text, text, boolean, date, text, jsonb
) from public, anon, authenticated;

grant execute on function public.record_foundation_compiled_claim_with_anchor(
  text, text, text, text, text, text, boolean, date, text, jsonb
) to service_role;

commit;
