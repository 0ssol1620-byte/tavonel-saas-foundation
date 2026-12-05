-- ---------------------------------------------------------------------------------------------
-- Rollback for migration 20261201000000_source_grants (WO-CN-05).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261201000000 was applied.
-- Drops the seven functions, then the four tables (events, device logins, bridge credentials, source grants), in that order.
--
--   1. Refuses while any grant, credential, login or event row exists: those rows are receipts of who allowed what, and a
--      rollback never deletes receipts. Turn TAVONEL_CONNECT_BRIDGE_ENABLED off, call POST /api/internal/source-grants/revoke-all,
--      and when the flag has been off for as long as the operator wants, export the rows, record the export in the campaign
--      ledger and remove them by a separate, named decision. Only then run this file.
--   2. Refuses while 20261201000100 (ingest plans) is still applied: it references these tables. Roll that back first.
--
-- Code deployed with the flag off never calls these functions; code with the flag on gets a 503 UNAVAILABLE from every Connect
-- route once they are gone. Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, run
--   delete from supabase_migrations.schema_migrations where version = '20261201000000';
-- in the same session, and write the version, the time and who ran it into the campaign ledger.
-- ---------------------------------------------------------------------------------------------
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regclass('public.foundation_source_grants') is null then
    raise exception 'rollback-20261201000000 refused: the grants table is not there (already rolled back, or never applied)';
  end if;
  if to_regclass('public.foundation_ingest_plans') is not null then
    raise exception 'rollback-20261201000000 refused: foundation_ingest_plans (20261201000100) still exists; roll it back first';
  end if;
  if exists (select 1 from public.foundation_source_grants)
    or exists (select 1 from public.foundation_bridge_credentials)
    or exists (select 1 from public.foundation_device_logins)
    or exists (select 1 from public.foundation_source_grant_events) then
    raise exception 'rollback-20261201000000 refused: grant, credential, login or event rows exist; they are receipts and are never deleted by a rollback';
  end if;
end
$guard$;

drop function public.revoke_all_foundation_source_grants();
drop function public.revoke_foundation_source_grant(text, uuid, uuid);
drop function public.list_foundation_source_grants(text, uuid, integer);
drop function public.authenticate_foundation_bridge_credential(text);
drop function public.poll_foundation_device_login(text, text, text, integer, integer);
drop function public.approve_foundation_device_login(text, uuid, bigint, text, text, boolean, text[], text[], text[], integer, bigint, integer, integer, timestamptz, text, text, boolean, jsonb);
drop function public.start_foundation_device_login(text, text, text, integer);

drop table public.foundation_source_grant_events;
drop table public.foundation_device_logins;
drop table public.foundation_bridge_credentials;
drop table public.foundation_source_grants;

commit;
