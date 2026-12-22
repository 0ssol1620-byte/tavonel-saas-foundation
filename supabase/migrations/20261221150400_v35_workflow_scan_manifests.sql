-- W35-55: scan_sources / classify_sources of the Workflow Control MCP (design: ai_hub/archive/to_pungsol/s55_workflow_scan_classify_design_done.md §4.3).
--
-- DRAFT. Never applied by its author to any production or hosted database; proven against an in-process PostgreSQL (PGlite) by
-- nextjs/lib/workflow-mcp-manifest.migration.test.ts. Real Supabase behaviour (its role setup, PostgREST error mapping) is NOT ASSESSED.
-- Ordering: 20261221150400 sorts after the four W35 migrations (ledger 150000, operation approvals 150100, policy epoch 150200,
-- audit and rate 150300) and is independent of them: it references no other table. Its rollback is
-- supabase/drafts/rollback-20261221150400-v35-workflow-scan-manifests.sql.
--
-- ADDITIVE ONLY: one new table and four new functions. Re-applicable: create-if-absent / create-or-replace / guarded.
--
-- What the table is
--   foundation_workflow_manifests   one row per (workspace, person, manifest). A scan builds the row page by page ('building'),
--                                   then seals it ('sealed', with the digest the agent names in classify_sources). The row holds
--                                   document ids, version keys, sizes and counts, and the partition ledgers of the classifier
--                                   (ids, offsets, counts and reason codes: no document text, no file name, no path). Rows are per
--                                   person: another person's digest reads as "not there". Rows expire (the reader never returns an
--                                   expired row and a create sweeps that person's expired rows).
--
-- Access: none for any client role; RLS on with no policy; service_role only through the four security-definer functions.
-- Every write is one statement compare-and-swap on a version column, so two concurrent callers cannot lose each other's work.

begin;

create table if not exists public.foundation_workflow_manifests (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  actor_ref text not null check (actor_ref ~ '^[a-f0-9]{16,64}$'),
  manifest_id text not null check (manifest_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  state text not null default 'building' check (state in ('building', 'sealed')),
  manifest_digest text check (manifest_digest is null or manifest_digest ~ '^sha256:[0-9a-f]{64}$'),
  -- Ready sources only: [{d: document id, vk: version key, o: 'upload'|'connector', p: provider|null, m: media type, b: bytes, a: added at|null}].
  -- 256 is twice the 128-document corpus bound: a scan that would pass 128 ready sources stops (ROOT_TOO_LARGE) instead of growing the row.
  entries jsonb not null default '[]'::jsonb check (jsonb_typeof(entries) = 'array' and jsonb_array_length(entries) <= 256),
  -- {reason code: count} for the sources that are listed but not ready.
  not_ready jsonb not null default '{}'::jsonb check (jsonb_typeof(not_ready) = 'object'),
  -- The id the next page starts after (keyset): the position of the scan, not a secret.
  scan_after text check (scan_after is null or char_length(scan_after) <= 128),
  scanned_count integer not null default 0 check (scanned_count >= 0),
  entries_version bigint not null default 0 check (entries_version >= 0),
  -- The classifier's DocumentLedger[] (library-partition.ts): plain JSON without document text.
  ledgers jsonb not null default '[]'::jsonb check (jsonb_typeof(ledgers) = 'array' and pg_column_size(ledgers) <= 2097152),
  ledger_version bigint not null default 0 check (ledger_version >= 0),
  -- The classifier's own bookkeeping: {retry: {document id: n}, held: {document id: reason code}} (sources it could not read, and why). Codes and counts only.
  classify_aux jsonb not null default '{}'::jsonb check (jsonb_typeof(classify_aux) = 'object'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (workspace_key, actor_ref, manifest_id),
  unique (workspace_key, actor_ref, manifest_digest),
  check ((state = 'sealed') = (manifest_digest is not null))
);
create index if not exists foundation_workflow_manifests_expiry on public.foundation_workflow_manifests (expires_at);

-- Create (p_expected = 0: the row must not exist) or advance (p_expected = entries_version) one building manifest.
-- Returns {ok, version} or {ok: false, reason: 'conflict'}. A person keeps at most 3 building manifests: a fourth create drops the oldest.
create or replace function public.foundation_workflow_manifest_put(
  p_workspace text, p_actor text, p_manifest text, p_expected bigint, p_entries jsonb, p_not_ready jsonb, p_scan_after text, p_scanned integer, p_ttl_seconds integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_version bigint;
begin
  if p_ttl_seconds is null or p_ttl_seconds not between 60 and 604800 or p_expected is null or p_expected < 0 then
    raise exception 'WORKFLOW_MANIFEST_ARGUMENT_INVALID';
  end if;
  if p_expected = 0 then
    delete from public.foundation_workflow_manifests where workspace_key = p_workspace and actor_ref = p_actor and expires_at <= now();
    delete from public.foundation_workflow_manifests where (workspace_key, actor_ref, manifest_id) in (
      select m.workspace_key, m.actor_ref, m.manifest_id from public.foundation_workflow_manifests m
      where m.workspace_key = p_workspace and m.actor_ref = p_actor and m.state = 'building'
      order by m.created_at desc, m.manifest_id offset 2);
    insert into public.foundation_workflow_manifests (workspace_key, actor_ref, manifest_id, entries, not_ready, scan_after, scanned_count, entries_version, expires_at)
    values (p_workspace, p_actor, p_manifest, p_entries, p_not_ready, p_scan_after, p_scanned, 1, now() + make_interval(secs => p_ttl_seconds))
    on conflict do nothing
    returning entries_version into v_version;
    if v_version is null then return jsonb_build_object('ok', false, 'reason', 'conflict'); end if;
    return jsonb_build_object('ok', true, 'version', v_version);
  end if;
  update public.foundation_workflow_manifests
     set entries = p_entries, not_ready = p_not_ready, scan_after = p_scan_after, scanned_count = p_scanned, entries_version = entries_version + 1
   where workspace_key = p_workspace and actor_ref = p_actor and manifest_id = p_manifest
     and entries_version = p_expected and state = 'building' and expires_at > now()
  returning entries_version into v_version;
  if v_version is null then return jsonb_build_object('ok', false, 'reason', 'conflict'); end if;
  return jsonb_build_object('ok', true, 'version', v_version);
end;
$$;

-- Seal a building manifest under its digest. When this person already holds a sealed manifest with that digest (the same set of
-- sources scanned twice), the new building row is dropped and the existing one answers: its classifier ledgers are kept.
create or replace function public.foundation_workflow_manifest_seal(p_workspace text, p_actor text, p_manifest text, p_digest text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_found boolean;
begin
  if p_digest is null or p_digest !~ '^sha256:[0-9a-f]{64}$' then raise exception 'WORKFLOW_MANIFEST_ARGUMENT_INVALID'; end if;
  select true into v_found from public.foundation_workflow_manifests
   where workspace_key = p_workspace and actor_ref = p_actor and manifest_digest = p_digest and expires_at > now();
  if v_found then
    delete from public.foundation_workflow_manifests where workspace_key = p_workspace and actor_ref = p_actor and manifest_id = p_manifest and state = 'building';
    return jsonb_build_object('ok', true, 'existing', true);
  end if;
  -- An expired sealed row of the same digest would trip the unique key: it is gone for every reader already.
  delete from public.foundation_workflow_manifests where workspace_key = p_workspace and actor_ref = p_actor and manifest_digest = p_digest and expires_at <= now();
  update public.foundation_workflow_manifests set state = 'sealed', manifest_digest = p_digest
   where workspace_key = p_workspace and actor_ref = p_actor and manifest_id = p_manifest and state = 'building' and expires_at > now()
  returning true into v_found;
  if v_found is null then return jsonb_build_object('ok', false, 'reason', 'conflict'); end if;
  return jsonb_build_object('ok', true, 'existing', false);
end;
$$;

-- One manifest of this person, by id or by digest; null when there is none or it expired.
create or replace function public.foundation_workflow_manifest_read(p_workspace text, p_actor text, p_manifest text, p_digest text)
returns jsonb language sql security definer set search_path = '' stable as $$
  select jsonb_build_object(
    'manifestId', m.manifest_id, 'state', m.state, 'manifestDigest', m.manifest_digest, 'entries', m.entries, 'notReady', m.not_ready,
    'scanAfter', m.scan_after, 'scannedCount', m.scanned_count, 'entriesVersion', m.entries_version, 'ledgers', m.ledgers,
    'ledgerVersion', m.ledger_version, 'aux', m.classify_aux, 'expiresAt', extract(epoch from m.expires_at) * 1000)
    from public.foundation_workflow_manifests m
   where m.workspace_key = p_workspace and m.actor_ref = p_actor and m.expires_at > now()
     and ((p_manifest is not null and m.manifest_id = p_manifest) or (p_manifest is null and p_digest is not null and m.manifest_digest = p_digest))
   limit 1;
$$;

-- Store the classifier's ledgers of a SEALED manifest. Compare-and-swap on ledger_version, one statement.
create or replace function public.foundation_workflow_ledgers_save(p_workspace text, p_actor text, p_manifest text, p_expected bigint, p_ledgers jsonb, p_aux jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_version bigint;
begin
  if p_expected is null or p_expected < 0 then raise exception 'WORKFLOW_MANIFEST_ARGUMENT_INVALID'; end if;
  update public.foundation_workflow_manifests set ledgers = p_ledgers, classify_aux = p_aux, ledger_version = ledger_version + 1
   where workspace_key = p_workspace and actor_ref = p_actor and manifest_id = p_manifest
     and ledger_version = p_expected and state = 'sealed' and expires_at > now()
  returning ledger_version into v_version;
  if v_version is null then return jsonb_build_object('ok', false, 'reason', 'conflict'); end if;
  return jsonb_build_object('ok', true, 'version', v_version);
end;
$$;

alter table public.foundation_workflow_manifests enable row level security;
revoke all on public.foundation_workflow_manifests from public, anon, authenticated, service_role;
revoke all on function public.foundation_workflow_manifest_put(text, text, text, bigint, jsonb, jsonb, text, integer, integer) from public, anon, authenticated, service_role;
revoke all on function public.foundation_workflow_manifest_seal(text, text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.foundation_workflow_manifest_read(text, text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.foundation_workflow_ledgers_save(text, text, text, bigint, jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.foundation_workflow_manifest_put(text, text, text, bigint, jsonb, jsonb, text, integer, integer) to service_role;
grant execute on function public.foundation_workflow_manifest_seal(text, text, text, text) to service_role;
grant execute on function public.foundation_workflow_manifest_read(text, text, text, text) to service_role;
grant execute on function public.foundation_workflow_ledgers_save(text, text, text, bigint, jsonb, jsonb) to service_role;

commit;
