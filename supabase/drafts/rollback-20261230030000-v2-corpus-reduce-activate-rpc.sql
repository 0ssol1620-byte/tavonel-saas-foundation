-- Rollback for migration 20261230030000_v2_corpus_reduce_activate_rpc.
--
-- Not a migration: run by hand, as one transaction. Drops the function only; rows it published stay, and are removed
-- by the deletion sweeps as before. Run this before the 20261230020000 rollback.
\set ON_ERROR_STOP on
begin;
drop function if exists public.activate_v2_corpus_reduce_plan(text, text, integer, text, jsonb);
commit;
