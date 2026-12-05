-- Rollback for migration 20261130012000_source_deletion_inventory_batches (WO-LI-3).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261130012000 was
-- applied. The migration is expand-only except for one function: it replaced
-- source_deletion_inventory_candidate (adding the exhausted-scan exclusion), so this restores the
-- 20260930013000 body first, before the tables that body would no longer reference are dropped.
-- Nothing else existing was replaced.
--
-- It refuses, and changes nothing, while any batch row exists. Those rows are the only record of
-- which objects a batched attestation sealed and of the listing chain its manifest names: a source
-- sealed through them has an attestation (and per-object purge rows) that this rollback would leave
-- without its inventory. Export them first
--   \copy public.source_deletion_inventory_scans to 'scans.csv' csv header
--   \copy public.source_deletion_inventory_batches to 'batches.csv' csv header
--   \copy public.source_deletion_inventory_batch_objects to 'batch_objects.csv' csv header
-- and set `tavonel.li3_rollback_discard_batches` to 'yes' inside this transaction.
--
-- Before rolling back, unset TAVONEL_SOURCE_DELETION_BATCHED on the app: with the flag off the worker
-- never calls these functions, and a source that was too large for one attestation is refused again
-- (fails closed, as before WO-LI-3), never half-handled. Rolling the tables back does not un-purge
-- anything: per-object receipts are in source_deletion_receipts, which this does not touch.
begin;

do $$
begin
  if (exists (select 1 from public.source_deletion_inventory_scans)
      or exists (select 1 from public.source_deletion_inventory_batches)
      or exists (select 1 from public.source_deletion_inventory_batch_objects))
     and pg_catalog.current_setting('tavonel.li3_rollback_discard_batches', true) is distinct from 'yes' then
    raise exception 'LI3_ROLLBACK_REFUSED_BATCH_EVIDENCE_EXISTS';
  end if;
end;
$$;

-- The candidate read as 20260930013000 defined it (no exhausted-scan exclusion). Grants are kept.
create or replace function public.source_deletion_inventory_candidate()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tombstone public.source_deletion_tombstones%rowtype;
  v_document_ids uuid[];
  v_document_keys text[];
begin
  for v_tombstone in
    select t.*
      from public.source_deletion_tombstones t
     where t.eligible_at <= pg_catalog.clock_timestamp()
       and public.source_legal_hold_state(t.workspace_key) = 'inactive'
       and not exists (
         select 1 from public.source_deletion_inventory_attestations a
          where a.deletion_id = t.deletion_id
       )
     order by (select pg_catalog.max(f.recorded_at) from public.source_deletion_worker_failures f
                where f.deletion_id = t.deletion_id and f.stage = 'inventory') nulls first,
              t.requested_at, t.deletion_id
  loop
    v_document_ids := public.source_deletion_document_ids(v_tombstone.deletion_id);
    v_document_keys := array(select d::text from pg_catalog.unnest(v_document_ids) d);

    continue when exists (
      select 1 from public.foundation_compute_reservations r
       where r.workspace_key = v_tombstone.workspace_key
         and r.document_id = any(v_document_ids)
         and r.state::text in ('reserved', 'dispatched')
    ) or exists (
      select 1 from public.foundation_compile_jobs j
       where j.workspace_key = v_tombstone.workspace_key
         and j.document_ids && v_document_keys
         and j.state::text not in ('review_required', 'ready', 'failed', 'cancelled')
    ) or exists (
      select 1 from public.foundation_jobs j
       where j.workspace_key = v_tombstone.workspace_key
         and j.job_type::text = 'source_import'
         and j.state::text in ('queued', 'leased')
    ) or public.source_deletion_publication_open(v_tombstone.workspace_key, v_document_ids);

    return pg_catalog.jsonb_build_object(
      'deletionId', v_tombstone.deletion_id,
      'workspaceKey', v_tombstone.workspace_key,
      'sourceId', v_tombstone.source_id,
      'documentIds', pg_catalog.to_jsonb(v_document_ids),
      'worldObjectKeys', pg_catalog.to_jsonb(array(
        select w.object_key from public.source_deletion_affected_worlds(v_tombstone.deletion_id) w
         order by w.object_key limit 65))
    );
  end loop;
  return null;
end;
$$;

drop function public.source_deletion_inventory_state(text, uuid);
drop function public.finalize_source_deletion_inventory_batches(text, integer, integer, integer, text, jsonb);
drop function public.restart_source_deletion_inventory(text, integer, text, boolean);
drop function public.record_source_deletion_inventory_batch(text, integer, integer, jsonb, text, text, text, jsonb);
drop function public.source_deletion_inventory_progress(text);
drop function public.source_deletion_inventory_batch_gate(text);
drop table public.source_deletion_inventory_batch_objects;
drop table public.source_deletion_inventory_batches;
drop table public.source_deletion_inventory_scans;

commit;
