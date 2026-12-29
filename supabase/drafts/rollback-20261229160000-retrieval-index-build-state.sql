-- Rollback for migration 20261229160000_retrieval_index_build_state.
--
-- Not a migration: run by hand, as one transaction. Turn TAVONEL_LARGE_WORLD_COMPILE off first.
-- The table holds working state only. A run that was mid-build stays `running`, no query reads it,
-- and the inline path's reclaim removes its units 15 minutes after it started.
\set ON_ERROR_STOP on
begin;

drop table if exists public.retrieval_index_build_state;

commit;
