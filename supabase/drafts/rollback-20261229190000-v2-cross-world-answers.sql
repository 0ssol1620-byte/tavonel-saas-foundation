-- Rollback for migration 20261229190000_v2_cross_world_answers.
--
-- Not a migration: run by hand, as one transaction. Drops both tables and every saved cross-World answer in them.
-- Turning TAVONEL_CROSS_WORLD_ASK off needs none of this: saved answers may stay, read only.
\set ON_ERROR_STOP on
begin;
drop table if exists public.cross_world_answer_citations;
drop table if exists public.cross_world_answers;
commit;
