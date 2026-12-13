-- Rollback for migration 20261213140000_jev_gate_control_plane (jev gate control plane: config, allowlist, external-spend
-- cap ledger, TDIL decision receipts, five service_role RPCs).
--
-- Not a migration: run by hand, as one transaction, against a database where 20261213140000 was applied, AFTER the site
-- is reverted to a build that no longer reads these tables or calls the five RPCs (the caller treats a gate failure as
-- "use the champion path", so the reverse order degrades to no gate rather than to wrong routing).
--
--   1. Refuses, changing nothing, unless the migration's objects are present (a second run, or a run on a database that
--      never had the migration, stops here).
--   2. Refuses, changing nothing, while foundation_jev_cap_ledger, foundation_jev_gate_receipts or
--      foundation_jev_gate_allowlist holds a row, or the singleton config row was changed from its seeded values
--      (mode 'off', cap 0, max pages 0, updated_by null). A settled ledger row is money already spent and a receipt is the
--      audit record of a routing decision; neither is deleted to make the rollback pass. Export the tables into the
--      incident record, then delete the rows deliberately and run this again.
--   3. Drops the five RPCs, then the four tables. Their indexes, check constraints, RLS setting and grants go with them.
--      No CASCADE: a dependency this draft does not know about fails the drop. The migration altered no existing object,
--      so there is nothing to restore.
--   4. Asserts every object is gone.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261213140000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regclass('public.foundation_jev_gate_config') is null
    or to_regclass('public.foundation_jev_gate_allowlist') is null
    or to_regclass('public.foundation_jev_cap_ledger') is null
    or to_regclass('public.foundation_jev_gate_receipts') is null
    or to_regprocedure('public.jev_gate_reserve(text,text,text,bigint,bigint,timestamptz,timestamptz,timestamptz,jsonb)') is null
    or to_regprocedure('public.jev_gate_settle(text,text,bigint,text,text)') is null
    or to_regprocedure('public.jev_gate_release(text,text)') is null
    or to_regprocedure('public.jev_gate_expire(timestamptz)') is null
    or to_regprocedure('public.jev_gate_record_receipts(jsonb)') is null then
    raise exception 'rollback-20261213140000 refused: the jev gate control plane objects are missing';
  end if;
  if exists (select 1 from public.foundation_jev_cap_ledger)
    or exists (select 1 from public.foundation_jev_gate_receipts)
    or exists (select 1 from public.foundation_jev_gate_allowlist) then
    raise exception 'jev_gate_control_plane_rollback_refused: the cap ledger, the receipts or the allowlist hold recorded rows';
  end if;
  if exists (select 1 from public.foundation_jev_gate_config
              where mode <> 'off' or daily_cap_micro <> 0 or max_pages_per_document <> 0 or updated_by is not null) then
    raise exception 'jev_gate_control_plane_rollback_refused: the gate config row was changed from its seeded OFF values';
  end if;
end
$guard$;

drop function public.jev_gate_reserve(text, text, text, bigint, bigint, timestamptz, timestamptz, timestamptz, jsonb);
drop function public.jev_gate_settle(text, text, bigint, text, text);
drop function public.jev_gate_release(text, text);
drop function public.jev_gate_expire(timestamptz);
drop function public.jev_gate_record_receipts(jsonb);

drop table public.foundation_jev_gate_receipts;
drop table public.foundation_jev_cap_ledger;
drop table public.foundation_jev_gate_allowlist;
drop table public.foundation_jev_gate_config;

do $verify$
begin
  if to_regclass('public.foundation_jev_gate_config') is not null
    or to_regclass('public.foundation_jev_gate_allowlist') is not null
    or to_regclass('public.foundation_jev_cap_ledger') is not null
    or to_regclass('public.foundation_jev_gate_receipts') is not null
    or to_regprocedure('public.jev_gate_reserve(text,text,text,bigint,bigint,timestamptz,timestamptz,timestamptz,jsonb)') is not null
    or to_regprocedure('public.jev_gate_settle(text,text,bigint,text,text)') is not null
    or to_regprocedure('public.jev_gate_release(text,text)') is not null
    or to_regprocedure('public.jev_gate_expire(timestamptz)') is not null
    or to_regprocedure('public.jev_gate_record_receipts(jsonb)') is not null then
    raise exception 'rollback-20261213140000: a jev gate control plane object survived the rollback';
  end if;
end
$verify$;

commit;
