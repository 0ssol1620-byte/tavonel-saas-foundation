-- Rollback for migration 20261207010000_world_entitlements (WO-CN-17). The lead renumbers both at merge.
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied.
-- The ordinary rollback of entitlements and mounts is NOT this file: it is unsetting TAVONEL_CATALOG_MOUNTS_ENABLED and redeploying,
-- which stops every call to the functions and keeps the rows. Run this file only after the site is on a build that sets the flag
-- nowhere, and after 20261207010100_founder_test_reset_world_mounts.sql has been rolled back first (the reset bodies name the mounts table).
--
-- It refuses, and changes nothing, while either table holds any row: entitlements are the record of what a workspace was given or paid
-- for, and deleting them is a destructive action that needs a recorded backup first. The operator exports them, records the backup in
-- the campaign ledger, deletes the rows, and only then runs this file.
--
-- A missing object stops the rollback (no existence guards on the drops). Afterwards the catalog fingerprint (nextjs/scripts/db/catalog-fingerprints.sql)
-- equals the one of the chain ending before this migration.
--
-- Recording it: this file deliberately does not edit supabase_migrations.schema_migrations. After it commits, the operator deletes the
-- migration's version row in the same session and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.foundation_world_mounts) or exists (select 1 from public.foundation_world_entitlements) then
    raise exception 'rollback_refused_world_entitlements_exist';
  end if;
end;
$$;

drop function public.list_foundation_world_mounts(text);
drop function public.list_foundation_world_entitlements(text);
drop function public.read_foundation_world_mount(text, text);
drop function public.unmount_foundation_world(text, uuid);
drop function public.mount_foundation_world(text, uuid);
drop function public.takedown_foundation_world_listing(text);
drop function public.revoke_foundation_world_entitlement(text, uuid, text, text);
drop function public.grant_foundation_world_entitlement(text, text, text, text, text, text, text, boolean, timestamptz);

drop table public.foundation_world_mounts;
drop table public.foundation_world_entitlements;

commit;
