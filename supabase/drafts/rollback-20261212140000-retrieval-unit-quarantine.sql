-- Rollback for migration 20261212140000_retrieval_unit_quarantine (retrieval unit quarantine registry, BACKLOG #23 option B).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261212140000 was applied, AFTER the
-- site is reverted to a build that no longer reads the registry or calls the two RPCs. The reverse order (registry gone,
-- new build live) fails closed: the store fails retrieval when the registry read fails rather than serving quarantined units.
--
--   1. Refuses, changing nothing, unless public.search_foundation_retrieval_units_lexical(text,text,text[],integer) and
--      public.search_foundation_retrieval_units_dense(text,text,text,double precision[],text,integer) are the bodies
--      20261212140000 installed (they reference foundation_retrieval_unit_quarantines), so a second run, or a run on a
--      database that never had the migration, stops here.
--   2. Refuses, changing nothing, while either table holds a row. A quarantine row is an operator's decision to keep a
--      contaminated unit out of retrieval; dropping it silently returns that unit to every search. The event log is the
--      audit record of who quarantined or cleared what, and why. Data is never deleted to make the rollback pass: export
--      both tables into the incident record, clear or re-handle the quarantined units deliberately, then delete the rows.
--   3. Restores the two search functions BEFORE any table is dropped, so nothing references the registry when it goes:
--        lexical  the body 0023_retrieval_search_rpc.sql installed (lines 32-81; no later migration redefines it);
--                 the migration redefinition guard's predecessor-hash 20261212140000 carries for it is
--                 7a532bf377ad91a3fb5036d6748aca6f2289a5a6b1e9b4b244967e002e788372
--        dense    the body 0052_dense_search_operator_path.sql installed (lines 35-130; it supersedes 0023's)
--                 6087ecc666c4647117733468a109b538043f3d17445d719c6eff8cc632552240
--      Both are copied byte for byte from those files, comments included (the db-rehearsal fingerprint is an md5 of
--      pg_get_functiondef). `create or replace` keeps owner and ACL; the revoke/grant of 0023 (lexical) and 0052 (dense)
--      are restated, as those files do, so this draft states the whole contract.
--   4. Drops quarantine_foundation_retrieval_unit(text,text,text,text) and
--      clear_foundation_retrieval_unit_quarantine(text,text,text,text), then the tables foundation_retrieval_unit_quarantine_events
--      (it references the registry) and foundation_retrieval_unit_quarantines. Their indexes, check constraints,
--      RLS setting and grants go with them. No CASCADE: a dependency this draft does not know about fails the drop.
--   5. Asserts the restored search functions no longer mention the registry, and that the registry objects are gone.
--
-- What the rollback brings back: lexical and dense candidate generation no longer exclude any unit in the database. The
-- application's own quarantine filter goes with the build revert in the first paragraph. Stored units, embeddings and
-- evidence were never edited by the migration and are not touched.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261212140000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regprocedure('public.search_foundation_retrieval_units_lexical(text,text,text[],integer)') is null
    or position('foundation_retrieval_unit_quarantines'
      in pg_get_functiondef(to_regprocedure('public.search_foundation_retrieval_units_lexical(text,text,text[],integer)'))) = 0
    or to_regprocedure('public.search_foundation_retrieval_units_dense(text,text,text,double precision[],text,integer)') is null
    or position('foundation_retrieval_unit_quarantines'
      in pg_get_functiondef(to_regprocedure('public.search_foundation_retrieval_units_dense(text,text,text,double precision[],text,integer)'))) = 0 then
    raise exception 'rollback-20261212140000 refused: the retrieval search functions are not the quarantine-aware bodies 20261212140000 installed';
  end if;
  if to_regclass('public.foundation_retrieval_unit_quarantines') is null
    or to_regclass('public.foundation_retrieval_unit_quarantine_events') is null then
    raise exception 'rollback-20261212140000 refused: the quarantine registry tables are missing';
  end if;
  if exists (select 1 from public.foundation_retrieval_unit_quarantines)
    or exists (select 1 from public.foundation_retrieval_unit_quarantine_events) then
    raise exception 'retrieval_unit_quarantine_rollback_refused: the quarantine registry or its event log holds recorded decisions';
  end if;
end
$guard$;

-- Lexical: the 0023_retrieval_search_rpc.sql body, lines 32-81, unchanged.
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

  -- Keep only letters/digits, deduplicate, drop empties. Mirrors SAFE_TOKEN in
  -- lexical-search.ts; enforced again here because the database is the trust boundary.
  select array_agg(distinct token)
    into v_safe_tokens
  from unnest(coalesce(p_query_tokens, array[]::text[])) as token
  where token ~ '^[[:alnum:]]+$' or token ~ '^\w+$';

  if v_safe_tokens is null or cardinality(v_safe_tokens) = 0 then
    raise exception 'retrieval_lexical_search_requires_safe_token';
  end if;

  -- OR across every (synonym-expanded) token, exactly as buildLexicalSearchQuery does:
  -- any one term matching makes a candidate, and ts_rank_cd orders by match quality.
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
  order by rank desc, u.unit_id asc
  limit p_limit;
end;
$$;

-- Dense: the 0052_dense_search_operator_path.sql body, lines 35-130, unchanged.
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

  -- The embedding space this profile actually stored. If the caller's vector does not
  -- match it, the two are not comparable and no distance should be computed at all.
  select e.dimension into v_stored_dimension
  from public.foundation_retrieval_embeddings e
  where e.workspace_key = p_workspace_key
    and e.retrieval_profile_id = p_retrieval_profile_id
  limit 1;

  if v_stored_dimension is null then
    -- No embeddings compiled for this profile yet: an empty result, not an error. The
    -- caller degrades to lexical/structure rather than failing the tenant's request.
    return;
  end if;

  if v_stored_dimension <> v_dimension then
    raise exception 'retrieval_dense_search_dimension_mismatch: stored % vs query %',
      v_stored_dimension, v_dimension;
  end if;

  v_query := p_query_embedding::public.vector;

  -- All three operators are ascending = best first: <=> and <-> are distances, and <#>
  -- returns the negative inner product. Each is written `operator(public.<op>)` because
  -- `set search_path = ''` above resolves an unqualified operator nowhere.
  if p_metric = 'cosine' then
    return query
    select fe.unit_id, (fe.embedding operator(public.<=>) v_query)::double precision as distance
    from public.foundation_retrieval_embeddings fe
    join public.foundation_retrieval_units fu
      on fu.workspace_key = fe.workspace_key and fu.unit_id = fe.unit_id
    where fe.workspace_key = p_workspace_key
      and fe.retrieval_profile_id = p_retrieval_profile_id
      and fu.compile_run_id = p_compile_run_id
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
    order by distance asc, fe.unit_id asc
    limit p_limit;
  end if;
end;
$$;

-- ACL as 0023 (lexical, dense) and 0052 (dense) left it.
revoke all on function public.search_foundation_retrieval_units_lexical(text, text, text[], integer)
  from public, anon, authenticated;
revoke all on function public.search_foundation_retrieval_units_dense(text, text, text, double precision[], text, integer)
  from public, anon, authenticated;

grant execute on function public.search_foundation_retrieval_units_lexical(text, text, text[], integer)
  to service_role;
grant execute on function public.search_foundation_retrieval_units_dense(text, text, text, double precision[], text, integer)
  to service_role;

-- Nothing reads the registry any more; remove the writers, then the event log (it references the registry), then the registry.
drop function public.quarantine_foundation_retrieval_unit(text, text, text, text);
drop function public.clear_foundation_retrieval_unit_quarantine(text, text, text, text);
drop table public.foundation_retrieval_unit_quarantine_events;
drop table public.foundation_retrieval_unit_quarantines;

do $verify$
begin
  if position('foundation_retrieval_unit_quarantines'
      in pg_get_functiondef(to_regprocedure('public.search_foundation_retrieval_units_lexical(text,text,text[],integer)'))) <> 0
    or position('foundation_retrieval_unit_quarantines'
      in pg_get_functiondef(to_regprocedure('public.search_foundation_retrieval_units_dense(text,text,text,double precision[],text,integer)'))) <> 0 then
    raise exception 'rollback-20261212140000: a restored search function still references the quarantine registry';
  end if;
  if to_regclass('public.foundation_retrieval_unit_quarantines') is not null
    or to_regclass('public.foundation_retrieval_unit_quarantine_events') is not null
    or to_regprocedure('public.quarantine_foundation_retrieval_unit(text,text,text,text)') is not null
    or to_regprocedure('public.clear_foundation_retrieval_unit_quarantine(text,text,text,text)') is not null then
    raise exception 'rollback-20261212140000: a quarantine registry object survived the rollback';
  end if;
end
$verify$;

commit;
