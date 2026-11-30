-- Rollback for migration 20261130012000_source_deletion_inventory_batches (WO-LI-3).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261130012000 was
-- applied. The migration is expand-only, so this only drops what it added; nothing existing was
-- replaced and nothing is restored.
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
