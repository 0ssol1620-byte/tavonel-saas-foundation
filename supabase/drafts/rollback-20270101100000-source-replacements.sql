-- Rollback for 20270101100000_source_replacements.sql. Drops the succession links; no other object depends on them.
-- The application reads a missing table as "no replacements".
begin;
drop table if exists public.foundation_source_replacements;
commit;
