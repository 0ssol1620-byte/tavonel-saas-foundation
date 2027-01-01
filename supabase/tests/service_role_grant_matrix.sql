-- What the server credential may actually do, table by table (finding R-2, migration 0053).
--
-- Before 0053 every `grant ... to service_role` in the chain was advisory: Supabase's default
-- privileges had already granted ALL on every table in `public`, and no migration revoked it. The
-- rehearsal proved that by catching `foundation_world_versions` UPDATE (foundation_world_lifecycle
-- test 13). This file is the whole matrix, so the next table added with a forgotten revoke is
-- caught by name rather than by whichever assertion happens to notice.
--
-- One `table_privs_are` per table rather than a grid of `ok(has_table_privilege(...))` cells:
-- `table_privs_are` asserts the EXACT privilege set, so each call covers that table's whole row of
-- the matrix and additionally fails on a privilege nobody listed. A four-verb grid would not
-- notice service_role keeping TRUNCATE, REFERENCES or TRIGGER, which is exactly what the default
-- `grant all` handed it.
--
-- The expected sets are the migrations' own statements, not a judgement about what the server
-- ought to have: 0053's header names the source migration for every row. Fourteen tables expect
-- `{}` because no migration ever granted service_role anything on them; the four
-- foundation_connection_inventory_* tables (20261002100000) also expect `{}`: RPC-only, as do
-- source_fingerprints and document_relations (20261104090500).

begin;
select plan(99);

-- ---------------------------------------------------------------------------
-- 1. Every table in public, in catalog order.
-- ---------------------------------------------------------------------------

select table_privs_are('public', 'billing_events', 'service_role', array[]::text[]);
select table_privs_are('public', 'connector_document_bindings', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'connector_source_suspensions', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'foundation_connector_page_snapshots', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'foundation_connector_checkpoints', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'credit_ledger_entries', 'service_role', array[]::text[]);
-- v2 (20261229010000-070000): service role only. A saved cross-World answer is never updated.
select table_privs_are('public', 'cross_world_answer_citations', 'service_role', array['SELECT', 'INSERT', 'DELETE']::text[]);
select table_privs_are('public', 'cross_world_answers', 'service_role', array['SELECT', 'INSERT', 'DELETE']::text[]);
select table_privs_are('public', 'customer_data_gate_receipts', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'customer_data_release_decisions', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'customer_data_workspace_decisions', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'document_relations', 'service_role', array[]::text[]);
select table_privs_are('public', 'document_tags', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'documents', 'service_role', array[]::text[]);
select table_privs_are('public', 'enterprise_audit_events', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'enterprise_daily_metrics', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'enterprise_governance_policies', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'enterprise_identity_configs', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'enterprise_organization_memberships', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'enterprise_organizations', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'enterprise_workspace_memberships', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'enterprise_workspaces', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_account_access_grants', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_active_worlds', 'service_role', array['SELECT']::text[]);
select table_privs_are('public', 'foundation_api_keys', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_api_rate_windows', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_billing_accounts', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_billing_events', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_change_notifications', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_compile_job_events', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'foundation_compile_jobs', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_compute_reservations', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_connection_batches', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_connections', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_connection_inventory_heads', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_connection_inventory_items', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_connection_inventory_pages', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_connection_inventory_scans', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_credit_ledger', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_developer_audit_events', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_intake_admissions', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_job_events', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'foundation_jobs', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
-- The query meter's two tables (20261117150000): RPC-only, the server role holds nothing on either (WO-CAT-8).
select table_privs_are('public', 'foundation_knowledge_query_holds', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_knowledge_query_windows', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_oauth_authorizations', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_oauth_connections', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'foundation_oauth_secret_envelopes', 'service_role', array['SELECT', 'INSERT', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_pending_reversals', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_retrieval_compile_runs', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_retrieval_embeddings', 'service_role', array['SELECT', 'INSERT', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_retrieval_profiles', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_retrieval_units', 'service_role', array['SELECT', 'INSERT', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_review_decisions', 'service_role', array['SELECT', 'INSERT']::text[]);
-- The remote MCP's audit and limiter (20261130014000, WO-MCP-3H): RPC-only, the server role holds nothing on the three tables.
select table_privs_are('public', 'foundation_mcp_audit_events', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_mcp_audit_rollup', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_mcp_rate_windows', 'service_role', array[]::text[]);
-- The router shadow trace (20261123130000, WO-RTR-2): RPC-only, the server role holds nothing on the table.
select table_privs_are('public', 'foundation_router_shadow_traces', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_self_service_trials', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_source_display_names', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'foundation_source_replacements', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'foundation_trial_daily_budget', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_trial_policy', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_trial_risk_events', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'foundation_trial_source_digests', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
-- Member source scopes (WO-C-T3): RPC-only, the server role holds nothing on the table.
select table_privs_are('public', 'foundation_workspace_member_source_scopes', 'service_role', array[]::text[]);
select table_privs_are('public', 'foundation_world_events', 'service_role', array['SELECT']::text[]);
select table_privs_are('public', 'foundation_world_versions', 'service_role', array['SELECT']::text[]);
select table_privs_are('public', 'gpu_job_reservations', 'service_role', array[]::text[]);
select table_privs_are('public', 'knowledge_graph_candidates', 'service_role', array[]::text[]);
select table_privs_are('public', 'paddle_customers', 'service_role', array[]::text[]);
select table_privs_are('public', 'paddle_subscriptions', 'service_role', array[]::text[]);
select table_privs_are('public', 'plans', 'service_role', array[]::text[]);
select table_privs_are('public', 'profiles', 'service_role', array[]::text[]);
select table_privs_are('public', 'registry_entities', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'registry_entity_keys', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
-- Chunked retrieval-index build state (20261229050000): rows leave only by cascade from their compile run.
select table_privs_are('public', 'retrieval_index_build_state', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'sanitization_proofs', 'service_role', array[]::text[]);
select table_privs_are('public', 'source_acl_snapshots', 'service_role', array['SELECT', 'INSERT']::text[]);
select table_privs_are('public', 'source_fingerprints', 'service_role', array[]::text[]);
select table_privs_are('public', 'source_representations', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'source_versions', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'sources', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'workspace_entitlements', 'service_role', array[]::text[]);
select table_privs_are('public', 'workspace_memberships', 'service_role', array[]::text[]);
select table_privs_are('public', 'workspaces', 'service_role', array[]::text[]);
select table_privs_are('public', 'world_catalog', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'world_entity_links', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'world_set_members', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
select table_privs_are('public', 'world_sets', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]);
-- v2 corpus_reduce plans (20261230020000): only the deletion sweeps remove a plan.
select table_privs_are('public', 'v2_corpus_reduce_plans', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
-- Its activation RPC (20261230030000): the server credential alone publishes a revision.
select ok(has_function_privilege('service_role', 'public.activate_v2_corpus_reduce_plan(text,text,integer,text,jsonb)', 'execute'),
  'the service role can activate a corpus_reduce revision');
select ok(not has_function_privilege('authenticated', 'public.activate_v2_corpus_reduce_plan(text,text,integer,text,jsonb)', 'execute'),
  'a signed-in client cannot');
-- W36-11 (20261208090000): the compile plan and ontology record tables are written by the two stores
-- through the service role; answers are append-only for it, so UPDATE is not in its row.
select table_privs_are('public', 'v36_compile_plans', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'v36_ontology_questions', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'v36_ontology_answers', 'service_role', array['SELECT', 'INSERT']::text[]);

-- ---------------------------------------------------------------------------
-- 2. The two ways the matrix above can be true and still leak.
-- ---------------------------------------------------------------------------

-- A table-level `revoke all` leaves column grants untouched, and `table_privs_are` reads the
-- table level only. A column grant that no table grant covers is therefore invisible to every
-- assertion above.
select is_empty($$
  select c.relname::text || '.' || a.attname || ':' || p.privilege_type
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
   cross join lateral (values ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) as p(privilege_type)
   where n.nspname = 'public'
     and c.relkind in ('r', 'p')
     and has_column_privilege('service_role', c.oid, a.attnum, p.privilege_type)
     and not has_table_privilege('service_role', c.oid, p.privilege_type)
     and not (c.relname = 'foundation_intake_admissions' and p.privilege_type = 'SELECT'
       and a.attname in ('workspace_key', 'document_id', 'confirmed_at'))
$$, 'service_role column-only privileges are limited to the three source-origin fields');

-- The default privilege is the reason R-2 existed at all: it re-grants ALL to service_role on
-- every table created after it. 0053 revokes it, so the next migration's table arrives with
-- nothing rather than with everything.
--
-- Asked of the roles that own tables here rather than of every role holding a default ACL, because
-- the rehearsal measured a fact the schema dump does not show (run 34022126727): `supabase_admin`
-- ALSO holds `grant all on tables to service_role` as a default privilege in `public`, and a
-- migration cannot revoke it -- migrations run as `postgres`, `alter default privileges for role X`
-- needs membership in X, and `postgres` is not a member of `supabase_admin` on this image. It is
-- inert on a database built from these files, because a default ACL applies only to tables its own
-- role creates and `supabase_admin` creates none here (all 58 are owned by `postgres`). Reported as
-- a finding rather than quietly excluded: this assertion goes red the day supabase_admin owns a
-- table in public, and what that role can reach on the hosted project is a Layer B question.
select is_empty($$
  select distinct pg_get_userbyid(d.defaclrole) || ' owns ' || c.relname::text
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_default_acl d
      on d.defaclrole = c.relowner and d.defaclnamespace = n.oid and d.defaclobjtype = 'r'
   where n.nspname = 'public'
     and c.relkind in ('r', 'p')
     and exists (select 1 from unnest(d.defaclacl) as entry where entry::text like 'service_role=%')
$$, 'no role that owns a table in public still re-grants future tables to service_role');

-- ---------------------------------------------------------------------------
-- 3. The billing projection's entry points (20261117140100, WO-CAT-3B).
-- ---------------------------------------------------------------------------

-- The server credential reaches the billing projection through v6 alone, which checks the signed binding
-- and records a durable rejection. v3 (0010/0011) was still executable and skipped both; v4 and v5 were
-- already closed. The remaining versions are reached by the function owner from inside v6.
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'apply\_foundation\_billing\_event%'
      and has_function_privilege('service_role', p.oid, 'EXECUTE')),
  'apply_foundation_billing_event_v6',
  'v6 is the only billing projection function the service role can execute');

select * from finish();
rollback;
