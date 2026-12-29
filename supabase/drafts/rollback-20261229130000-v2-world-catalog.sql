-- Rollback for migration 20261229130000_v2_world_catalog.
--
-- Not a migration: run by hand, after TAVONEL_WORLD_ROUTER is unset. Dropping the tables DELETES every World set and its
-- members, so export them first if anyone still needs them. A missing table stops the rollback (no `if exists`).
\set ON_ERROR_STOP on
begin;

drop table public.world_set_members;
drop table public.world_sets;
drop table public.world_catalog;

commit;
