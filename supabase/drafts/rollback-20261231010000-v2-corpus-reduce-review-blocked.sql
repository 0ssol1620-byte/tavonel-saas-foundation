-- Rollback of 20261231010000_v2_corpus_reduce_review_blocked. Deploy code that does not write `review_blocked` first;
-- a newer runner copes with the old check by writing `building`.
begin;

update public.v2_corpus_reduce_plans set status = 'building' where status = 'review_blocked';
alter table public.v2_corpus_reduce_plans drop constraint v2_corpus_reduce_plans_status_check;
alter table public.v2_corpus_reduce_plans add constraint v2_corpus_reduce_plans_status_check
  check (status in ('planned', 'building', 'ready', 'failed', 'invalidated'));

commit;
