-- WO-RTR-FND-2: router shadow, candidate policies and pre-read features. Expand-only and idempotent; the shadow keeps zero authority.
--
-- Two nullable jsonb columns on public.foundation_router_shadow_traces (20261124000200, widened by 20261130100000):
--   pre_features        what is known about a document BEFORE any reader runs (media_type, text_layer, language_hint). A feature
--                       that was not measured is absent from the object; the column is null when none was. Never an output of
--                       the incumbent reader (page class, conflicts and reasons stay in their own columns and stay post-read).
--   candidate_policies  policy id -> the route that policy WOULD choose from pre_features alone (or 'abstain'). Recorded, never
--                       executed: no reader or model runs for it.
-- Operational and semantic outcome fields and the cost columns are unchanged (outcome_class / run_outcome_class, cost_usd /
-- cost_reason); nothing new is estimated by hand.
--
-- Expand only: no column or row is removed or rewritten, trace_version stays 2, the key formula is unchanged, and the writer
-- still accepts the v1 key set and the v2 key set exactly as before. A third key set (v2 plus the two new keys) is accepted;
-- anything else refuses the call whole. Table privileges are unchanged (none; RLS stays enabled with no policy).
--
-- Order: after 20261130100000 (router shadow trace v2), which it extends. A build that writes the new key set against a database
-- without this file is refused whole, logs ROUTER_SHADOW_REQUEST_INVALID and compiles exactly as before: apply this first.
-- Rollback: supabase/drafts/rollback-20261130100100-router-shadow-trace-candidate-policies.sql (refuses while any row carries a
-- pre_features or candidate_policies value).
-- predecessor-hash: public.record_router_shadow_traces 563521574230540ae9111ac971ac1307bfb5bd6af1ff4488bdd8f4e65e2f7a44
-- predecessor: public.record_router_shadow_traces 20261130100000
begin;

alter table public.foundation_router_shadow_traces
  add column if not exists pre_features jsonb,
  add column if not exists candidate_policies jsonb;

-- Pure validator, used by the table check: one definition of what a feature object and a policy map may hold.
create or replace function public.router_shadow_extension_valid(p_features jsonb, p_policies jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select (p_features is null or (
      pg_catalog.jsonb_typeof(p_features) = 'object'
      and not exists (
        select 1 from pg_catalog.jsonb_each(p_features) as f(k, v)
         where not ((f.k = 'media_type' and f.v = '"application/pdf"'::pg_catalog.jsonb)
           or (f.k = 'text_layer' and f.v in ('"present"'::pg_catalog.jsonb, '"absent"'::pg_catalog.jsonb))
           or (f.k = 'language_hint' and pg_catalog.jsonb_typeof(f.v) = 'string'
               and (f.v #>> '{}') ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'))
      )))
    and (p_policies is null or (
      pg_catalog.jsonb_typeof(p_policies) = 'object'
      and (select pg_catalog.count(*) from pg_catalog.jsonb_object_keys(p_policies)) between 1 and 8
      and not exists (
        select 1 from pg_catalog.jsonb_each(p_policies) as f(k, v)
         where not (f.k ~ '^[a-z0-9_]{1,64}$' and pg_catalog.jsonb_typeof(f.v) = 'string' and (f.v #>> '{}') ~ '^[a-z0-9_]{1,64}$')
      )));
$$;

revoke all on function public.router_shadow_extension_valid(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.router_shadow_extension_valid(jsonb, jsonb) to service_role;

-- A v1 row carries neither field; a v2 row carries them only in the shapes the validator admits.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_constraint
                  where conrelid = 'public.foundation_router_shadow_traces'::regclass
                    and conname = 'foundation_router_shadow_traces_policies_shape') then
    alter table public.foundation_router_shadow_traces
      add constraint foundation_router_shadow_traces_policies_shape check (coalesce(
        (trace_version = 2 or (pre_features is null and candidate_policies is null))
        and public.router_shadow_extension_valid(pre_features, candidate_policies), false));
  end if;
end;
$$;

-- Each element carries exactly the v1, the v2 or the v3 key set (v2 plus the two new keys); anything else refuses the call whole.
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
  v_keys_v3 constant text[] := v_keys_v2 || array['pre_features', 'candidate_policies'];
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
             case when e.item ? 'candidate_policies' then v_keys_v3
                  when e.item ? 'run_outcome_class' then v_keys_v2 else v_keys end) as k)
        -- v3: the policy map is an object and the feature object is an object or null; the table check validates what they hold.
        or (e.item ? 'candidate_policies' and (pg_catalog.jsonb_typeof(e.item -> 'candidate_policies') <> 'object'
            or pg_catalog.jsonb_typeof(e.item -> 'pre_features') not in ('object', 'null')))
  ) then
    raise exception 'router_shadow_request_invalid' using errcode = '22023';
  end if;

  insert into public.foundation_router_shadow_traces (
    trace_key, workspace_key, run_kind, run_ref, document_id, version_key, page_index0, input_sha256,
    ocr_schema_version, reader_revision, reader_binding_sha256, page_class, incumbent_route, evidence_row_id,
    table_version, table_sha256, agrees_with_incumbent, cost_usd, cost_reason, outcome_class, reason_code,
    recognition_conflict_count, trace_version, candidate_route, pre_page_count, pre_source_bytes,
    run_outcome_class, run_reason_code, pre_features, candidate_policies)
  select 'sha256:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws('|',
           r.run_ref, r.document_id::text, r.version_key, coalesce(r.page_index0::text, 'document'), r.table_sha256), 'UTF8')), 'hex'),
         p_workspace_key, r.run_kind, r.run_ref, r.document_id, r.version_key, r.page_index0, r.input_sha256,
         r.ocr_schema_version, r.reader_revision, r.reader_binding_sha256, r.page_class, r.incumbent_route, r.evidence_row_id,
         r.table_version, r.table_sha256, r.agrees_with_incumbent, r.cost_usd, r.cost_reason, r.outcome_class, r.reason_code,
         r.recognition_conflict_count, case when e.item ? 'run_outcome_class' then 2 else 1 end, r.candidate_route,
         r.pre_page_count, r.pre_source_bytes, r.run_outcome_class, r.run_reason_code,
         case when pg_catalog.jsonb_typeof(e.item -> 'pre_features') = 'object' then e.item -> 'pre_features' end,
         case when pg_catalog.jsonb_typeof(e.item -> 'candidate_policies') = 'object' then e.item -> 'candidate_policies' end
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
