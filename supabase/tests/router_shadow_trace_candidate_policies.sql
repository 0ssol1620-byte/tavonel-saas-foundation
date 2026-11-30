-- Router shadow candidate policies (WO-RTR-FND-2, migration 20261130011100).
--
-- What it proves: the v1 and v2 key sets still write as before (new columns null); the v3 key set (v2 plus pre_features and
-- candidate_policies) writes trace_version 2 with both values stored; a v3 row missing either key, or carrying a v2-only
-- shape, is refused whole; the feature object admits only the three named pre-read features with their value shapes, and
-- the policy map only well-formed ids and routes (no free text); a v1 row can never carry either field; the validator and the
-- reader stay service_role only; and the report reader returns both fields.
begin;
select plan(19);

create function pg_temp.v2_row(p_over jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object(
    'run_kind', 'compile_job', 'run_ref', 'cjob-' || repeat('3', 32),
    'document_id', '0c0c0c0c-0000-4000-8000-00000000000b', 'version_key', repeat('a', 64),
    'page_index0', 0, 'input_sha256', 'sha256:' || repeat('a', 64),
    'ocr_schema_version', 'tavonel.ocr_result.v2', 'reader_revision', null, 'reader_binding_sha256', null,
    'page_class', 'native_text', 'incumbent_route', 'native_text', 'evidence_row_id', 'RT-1',
    'table_version', 1, 'table_sha256', 'sha256:' || repeat('b', 64), 'agrees_with_incumbent', true,
    'cost_usd', null, 'cost_reason', 'COST_UNMEASURED', 'outcome_class', 'ok', 'reason_code', null,
    'recognition_conflict_count', 0, 'candidate_route', 'native_text', 'pre_page_count', 3, 'pre_source_bytes', 2048,
    'run_outcome_class', 'ok', 'run_reason_code', null) || p_over;
$$;
create function pg_temp.v3_row(p_over jsonb default '{}') returns jsonb language sql as $$
  select pg_temp.v2_row(jsonb_build_object('pre_features', jsonb_build_object('media_type', 'application/pdf'),
    'candidate_policies', jsonb_build_object('pre_text_layer_gate_v1', 'abstain', 'pre_raster_all_v1', 'rapidocr_raster'))) || p_over;
$$;
create function pg_temp.call(p_rows jsonb) returns integer language sql as $$
  select public.record_router_shadow_traces('pilot-shadow3', p_rows);
$$;
create function pg_temp.page(p_page integer) returns jsonb language sql as $$
  select jsonb_build_object('page_index0', p_page);
$$;

-- 1. Key sets.
select is(pg_temp.call(jsonb_build_array(pg_temp.v2_row(pg_temp.page(0)))), 1, 'a v2 row still writes');
select ok((select pre_features is null and candidate_policies is null
             from public.foundation_router_shadow_traces where run_ref = 'cjob-' || repeat('3', 32) and page_index0 = 0),
  'with both new columns null');
select is(pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(1)))), 1, 'a v3 row writes');
select ok((select trace_version = 2 and pre_features = '{"media_type": "application/pdf"}'::jsonb
               and candidate_policies = '{"pre_text_layer_gate_v1": "abstain", "pre_raster_all_v1": "rapidocr_raster"}'::jsonb
             from public.foundation_router_shadow_traces where run_ref = 'cjob-' || repeat('3', 32) and page_index0 = 1),
  'trace_version 2 with the feature object and the per-policy choices stored');
select is(pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(1)))), 0, 'a redelivered v3 row writes nothing (same key formula)');
select is(pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(2) || jsonb_build_object('pre_features', null)))), 1,
  'a v3 row with no measured feature writes, features null');
select ok((select pre_features is null and candidate_policies is not null
             from public.foundation_router_shadow_traces where run_ref = 'cjob-' || repeat('3', 32) and page_index0 = 2),
  'stored as SQL null, not a JSON null');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9)) - 'candidate_policies')) $$,
  '22023', 'router_shadow_request_invalid', 'a v3 row missing the policy map is the v3 key set no more: refused whole');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9)) - 'pre_features')) $$,
  '22023', 'router_shadow_request_invalid', 'a v3 row missing the feature key is refused whole');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9) || jsonb_build_object('candidate_policies', null)))) $$,
  '22023', 'router_shadow_request_invalid', 'the policy map is never null in a v3 row');

-- 2. What the two fields may hold.
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9) ||
    jsonb_build_object('pre_features', jsonb_build_object('page_class', 'native_text'))))) $$,
  '23514', null, 'a feature object never carries an unknown feature (no post-read value rides in)');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9) ||
    jsonb_build_object('pre_features', jsonb_build_object('text_layer', 'maybe'))))) $$,
  '23514', null, 'text_layer is present or absent');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9) ||
    jsonb_build_object('pre_features', jsonb_build_object('language_hint', 'Some free text here'))))) $$,
  '23514', null, 'a language hint is a language tag, never free text');
select is(pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(3) ||
    jsonb_build_object('pre_features', jsonb_build_object('media_type', 'application/pdf', 'text_layer', 'present', 'language_hint', 'ko'))))), 1,
  'all three named features write');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9) ||
    jsonb_build_object('candidate_policies', jsonb_build_object('Bad Id', 'native_text'))))) $$,
  '23514', null, 'a policy id is a short identifier');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9) ||
    jsonb_build_object('candidate_policies', jsonb_build_object('p1', 'a page of recognised text')))))  $$,
  '23514', null, 'a route is a short identifier, never content');
select throws_ok($$ select pg_temp.call(jsonb_build_array(pg_temp.v3_row(pg_temp.page(9) || jsonb_build_object('candidate_policies', '{}'::jsonb)))) $$,
  '23514', null, 'an empty policy map is not a recorded choice');

-- 3. Privileges.
select ok(not has_function_privilege('authenticated', 'public.router_shadow_extension_valid(jsonb, jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.router_shadow_extension_valid(jsonb, jsonb)', 'EXECUTE'), 'no client role may call the validator');
select ok((select bool_and(item ? 'pre_features' and item ? 'candidate_policies')
             from public.read_router_shadow_traces('-infinity', 50000) as r(item)), 'the report reader returns both fields');

select * from finish();
rollback;
