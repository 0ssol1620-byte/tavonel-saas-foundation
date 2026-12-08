-- W36-11 — the three tables the compile-plan and ontology-question routes store into.
--
-- Promoted from docs/v36/sql/W36-11_schema_draft.sql (PR #301's reviewed draft) unchanged in substance, and
-- numbered above the repository head (20261207020000). This file is what `supabase db reset` applies to a
-- throwaway Postgres in the DB rehearsal job, and its proof is supabase/tests/v36_workflow_plans.sql. It is
-- NOT yet applied to the hosted production project: that is a separate reviewed release step, and applying
-- it alone turns nothing on, because every route that reads these tables is behind a flag that is off.
--
-- The code that reads these tables is the five routes under nextjs/app/api/v1/ (compile-plans x3,
-- ontology/questions x2) through nextjs/lib/v36/compile-plan-store.ts and ontology-question-store.ts. Those
-- routes are dark unless TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED / TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED
-- is exactly "true", and without these tables they answer 503 rather than inventing a row.
--
-- Three tables, one door each:
--
--   v36_compile_plans      one preflight plan per (workspace, digest). `plan` is the canonical plan the digest
--                          was computed over; the state machine is preflighted -> approved -> requested, and a
--                          row leaves each state once (the store's PATCHes compare-and-swap on `state`).
--                          `expires_at` bounds both approval and request.
--   v36_ontology_questions one question about one basis digest, asked either by a grant (agent) or by a person
--                          in their session. `asked_by_ref` is the grant for an agent and null for a person:
--                          the check constraint makes the other combination unrepresentable.
--   v36_ontology_answers   one answered/deferred/unknown/rejected record per question, attributed to a person
--                          and a recorded time. It is an assertion, not a value: `supersedes` names an earlier
--                          answer instead of editing it, and unknown/rejected carry no text.
--
-- Append-only: answers get select and insert, never update or delete. Questions get update only for the one
-- state transition the routes make. No API role reads any of these tables directly; every read goes through
-- the service role in the routes that already decide scope.
--
-- Expand-only and re-runnable: every create is `if not exists`, so the rehearsal's second pass replays it.
-- Rollback: drop the three tables in the reverse order (answers, questions, plans). Nothing else references
-- them.

begin;

create table if not exists public.v36_compile_plans (
  id uuid primary key default gen_random_uuid(),
  workspace_key text not null,
  plan_digest text not null check (plan_digest ~ '^sha256:[a-f0-9]{64}$'),
  plan jsonb not null,
  state text not null default 'preflighted' check (state in ('preflighted', 'approved', 'requested')),
  collection_id text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null,
  created_by_user_id uuid not null,
  approved_at timestamptz,
  approved_by_user_id uuid,
  job_id text,
  constraint v36_compile_plans_workspace_digest unique (workspace_key, plan_digest),
  constraint v36_compile_plans_approved_has_time check (state = 'preflighted' or approved_at is not null),
  constraint v36_compile_plans_requested_has_job check (state <> 'requested' or job_id is not null),
  constraint v36_compile_plans_expiry_after_creation check (expires_at > created_at)
);

create index if not exists v36_compile_plans_expiry_idx on public.v36_compile_plans (expires_at);

create table if not exists public.v36_ontology_questions (
  id uuid primary key default gen_random_uuid(),
  workspace_key text not null,
  collection_id text not null,
  basis_digest text not null check (basis_digest ~ '^sha256:[a-f0-9]{64}$'),
  question text not null check (length(btrim(question)) between 1 and 500),
  asked_by text not null check (asked_by in ('agent', 'person')),
  asked_by_ref text,
  asked_at timestamptz not null,
  evidence_ids jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence_ids) = 'array'),
  state text not null default 'open' check (state in ('open', 'answered', 'deferred', 'unknown', 'rejected')),
  constraint v36_ontology_questions_asker_ref check ((asked_by = 'agent') = (asked_by_ref is not null))
);

create index if not exists v36_ontology_questions_workspace_idx on public.v36_ontology_questions (workspace_key, collection_id, asked_at desc);

create table if not exists public.v36_ontology_answers (
  id uuid primary key default gen_random_uuid(),
  question_id uuid not null references public.v36_ontology_questions (id),
  workspace_key text not null,
  state text not null check (state in ('answered', 'deferred', 'unknown', 'rejected')),
  text text,
  person_id uuid not null,
  display_name text,
  recorded_at timestamptz not null,
  defer_until timestamptz,
  supersedes uuid references public.v36_ontology_answers (id),
  constraint v36_ontology_answers_one_per_question unique (question_id),
  constraint v36_ontology_answers_words check (
    (state = 'answered' and text is not null and length(text) between 1 and 1000 and defer_until is null)
    or (state = 'deferred' and text is null and defer_until is not null and defer_until > recorded_at)
    or (state in ('unknown', 'rejected') and text is null and defer_until is null)
  )
);

create index if not exists v36_ontology_answers_question_idx on public.v36_ontology_answers (question_id);

alter table public.v36_compile_plans enable row level security;
alter table public.v36_ontology_questions enable row level security;
alter table public.v36_ontology_answers enable row level security;

-- No policy is created: nothing in the API roles reads these tables. Only the service role, in the routes,
-- reads and writes them; RLS with no policy is the denial of everything else.
revoke all on public.v36_compile_plans from public, anon, authenticated;
revoke all on public.v36_ontology_questions from public, anon, authenticated;
revoke all on public.v36_ontology_answers from public, anon, authenticated;

grant select, insert, update on public.v36_compile_plans to service_role;
grant select, insert, update on public.v36_ontology_questions to service_role;
-- Answers are append-only for the service role too: an answer is superseded by a new row, never rewritten.
grant select, insert on public.v36_ontology_answers to service_role;

commit;
