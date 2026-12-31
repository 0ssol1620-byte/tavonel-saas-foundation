-- A corpus_reduce plan whose only unfinished shards wait for a person's review is `review_blocked`, not `building`
-- (nextjs/lib/v2-corpus-reduce-runner.ts).
--
-- NOT applied to the hosted project by this change. Until it is, the runner keeps such a plan as `building` and names
-- the waiting shards in plan.run.review.
-- Rollback: supabase/drafts/rollback-20261231010000-v2-corpus-reduce-review-blocked.sql.
--
-- ADDITIVE ONLY: one more allowed value of an existing check.

begin;

alter table public.v2_corpus_reduce_plans drop constraint v2_corpus_reduce_plans_status_check;
alter table public.v2_corpus_reduce_plans add constraint v2_corpus_reduce_plans_status_check
  check (status in ('planned', 'building', 'review_blocked', 'ready', 'failed', 'invalidated'));

commit;
