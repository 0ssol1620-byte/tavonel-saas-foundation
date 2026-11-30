-- Rollback for migration 20261130011100_router_shadow_trace_candidate_policies (WO-RTR-FND-2).
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied. The ordinary rollback
-- of the candidate-policy columns is NOT this file: it is deploying a build whose store writes the v2 key set (or unsetting
-- TAVONEL_ROUTER_SHADOW_ENABLED), which keeps every row. Run this only after the site is on such a build: a build that still
-- writes the new key set against the restored v2 writer is refused whole, logs ROUTER_SHADOW_REQUEST_INVALID and compiles as before.
--
-- It refuses, and changes nothing, while any row carries a pre_features or candidate_policies value: those are append-only
-- evidence for the shadow report, and deleting them is a destructive action that needs a recorded backup first. The operator
-- exports them, records the backup in the campaign ledger, nulls or deletes them, and only then runs this file.
--
-- Otherwise it restores the 20261130011000 writer body verbatim, drops the table check, the validator and the two columns. A
-- missing object stops the rollback (no `if exists`). Afterwards the catalog fingerprint
-- (nextjs/scripts/db/catalog-fingerprints.sql) equals the one of the chain ending at 20261130011000.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator deletes the
-- migration's version row in the same session and writes the version, the time and who ran it into the campaign ledger.
-- ROLLBACK ORDER: this file (20261130011100) FIRST, then rollback-20261130011000-router-shadow-trace-v2.sql. The candidate-policy migration
-- extends the v2 writer, so v2 cannot be rolled back while this one is applied (its restored writer would be replaced again by this file's).
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.foundation_router_shadow_traces where pre_features is not null or candidate_policies is not null) then
    raise exception 'rollback_refused_router_shadow_policy_rows_exist';
  end if;
end;
$$;

alter table public.foundation_router_shadow_traces
  drop constraint foundation_router_shadow_traces_policies_shape;

drop function public.router_shadow_extension_valid(jsonb, jsonb);

alter table public.foundation_router_shadow_traces
  drop column pre_features,
  drop column candidate_policies;

-- 20261130011000's writer body, verbatim.
create or replace function public.record_router_shadow_traces(p_workspace_key text, p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_keys constant text[] := array['run_kind', 'run_ref', 'document_id', 'version_key', 'page_index0', 'input_sha256',
    'ocr_schema_version', 'reader_revision', 'reader_binding_sha256', 'page_class', 'incumbent_route',
    'evidence_row_id', 'table_version', 'table_sha256', 'agrees_with_incumbent', 'cost_usd', 'cost_reason',
    'outcome_class', 'reason_code', 'recognition_conflict_count'];
  v_keys_v2 constant text[] := v_keys || array['candidate_route', 'pre_page_count', 'pre_source_bytes',
    'run_outcome_class', 'run_reason_code'];
  v_inserted integer;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_rows is null or pg_catalog.jsonb_typeof(p_rows) <> 'array'
     or pg_catalog.jsonb_array_length(p_rows) < 1 or pg_catalog.jsonb_array_length(p_rows) > 20000 then
    raise exception 'router_shadow_request_invalid' using errcode = '22023';
  end if;
  if exists (
    select 1 from pg_catalog.jsonb_array_elements(p_rows) as e(item)
     where pg_catalog.jsonb_typeof(e.item) <> 'object'
        or (select pg_catalog.array_agg(k order by k) from pg_catalog.jsonb_object_keys(e.item) as k)
           is distinct from (select pg_catalog.array_agg(k order by k) from pg_catalog.unnest(
             case when e.item ? 'run_outcome_class' then v_keys_v2 else v_keys end) as k)
  ) then
    raise exception 'router_shadow_request_invalid' using errcode = '22023';
  end if;

  insert into public.foundation_router_shadow_traces (
    trace_key, workspace_key, run_kind, run_ref, document_id, version_key, page_index0, input_sha256,
    ocr_schema_version, reader_revision, reader_binding_sha256, page_class, incumbent_route, evidence_row_id,
    table_version, table_sha256, agrees_with_incumbent, cost_usd, cost_reason, outcome_class, reason_code,
    recognition_conflict_count, trace_version, candidate_route, pre_page_count, pre_source_bytes,
    run_outcome_class, run_reason_code)
  select 'sha256:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws('|',
           r.run_ref, r.document_id::text, r.version_key, coalesce(r.page_index0::text, 'document'), r.table_sha256), 'UTF8')), 'hex'),
         p_workspace_key, r.run_kind, r.run_ref, r.document_id, r.version_key, r.page_index0, r.input_sha256,
         r.ocr_schema_version, r.reader_revision, r.reader_binding_sha256, r.page_class, r.incumbent_route, r.evidence_row_id,
         r.table_version, r.table_sha256, r.agrees_with_incumbent, r.cost_usd, r.cost_reason, r.outcome_class, r.reason_code,
         r.recognition_conflict_count, case when e.item ? 'run_outcome_class' then 2 else 1 end, r.candidate_route,
         r.pre_page_count, r.pre_source_bytes, r.run_outcome_class, r.run_reason_code
    from pg_catalog.jsonb_array_elements(p_rows) as e(item)
   cross join lateral pg_catalog.jsonb_to_record(e.item) as r(
      run_kind text, run_ref text, document_id uuid, version_key text, page_index0 integer, input_sha256 text,
      ocr_schema_version text, reader_revision text, reader_binding_sha256 text, page_class text, incumbent_route text,
      evidence_row_id text, table_version integer, table_sha256 text, agrees_with_incumbent boolean, cost_usd numeric,
      cost_reason text, outcome_class text, reason_code text, recognition_conflict_count integer, candidate_route text,
      pre_page_count integer, pre_source_bytes bigint, run_outcome_class text, run_reason_code text)
  on conflict (trace_key) do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$$;

revoke all on function public.record_router_shadow_traces(text, jsonb) from public, anon, authenticated;
grant execute on function public.record_router_shadow_traces(text, jsonb) to service_role;

commit;
