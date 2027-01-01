-- Rollback for 20270101100000_source_display_names.sql. Drops every stored file name; nothing else changes.
begin;
drop trigger if exists source_display_name_forget_deleted on public.source_deletion_tombstones;
drop table if exists public.foundation_source_display_names;
drop function if exists public.guard_source_display_name();
commit;
