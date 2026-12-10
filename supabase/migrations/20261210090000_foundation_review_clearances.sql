-- Review clearances: one person's recorded decision, for ONE contradiction-family review reason, on ONE exact candidate.
--
-- Why this exists. A candidate whose compile ended `review_required` could never be activated, whatever the
-- reason. Owner decision 2026-12-10 (docs/adr/0011-world-above-one-part.md, "Amendment 2026-12-10") narrows that:
-- the three contradiction-family reasons are a judgement about content, and a person may review each one and accept
-- it. Everything else (OCR, integrity, security blockers, any code not listed) stays a defect and is never cleared.
--
-- What a row is. "I reviewed reason R on the candidate with manifest digest D, and accept it, for this written
-- reason." The three things the product refuses to give up are enforced here as well as in the application:
--
--   per reason        reason_key is the full review reason string (`CONTRADICTION_CANDIDATE:<claimA>:<claimB>`),
--                     and (workspace, collection, digest, reason_key) is unique: one decision per reason, never one
--                     consent for the lot.
--   bound to a digest manifest_digest is part of the key. A recompile has another digest, so it inherits nothing.
--   server decides    only the service role reads or writes the table. The promote route reads the stored artifact
--                     and these rows together; no client state is consulted.
--
-- The check on reason_key is defence in depth, not the rule: the rule is nextjs/lib/review-clearance.ts
-- (REVIEWABLE_REASON_CODES), and nextjs/lib/review-clearance-migration.test.ts fails if this list and that one differ.
-- A reason of any other family cannot be stored at all, so a bug in the application cannot turn an OCR conflict into
-- a cleared one.
--
-- Append-only. The service role gets select and insert, never update or delete: a decision is evidence of who looked,
-- what they wrote and when, and the activation history reads it. A second insert for the same reason is the unique
-- violation (the route reports the first decision as the one that stands); it is never an overwrite.
--
-- No foreign keys, like the v36 tables: a decision must outlive neither more nor less than the rows it describes, and a
-- restrict key to users or billing accounts would block a workspace or account deletion over an audit row.
--
-- Not applied to the hosted project by this change: a separate reviewed release step. Until it is applied the routes
-- that read this table answer "unavailable" and the gate stays CLOSED for review_required candidates (fail closed).
-- Expand-only and re-runnable. Rollback: supabase/drafts/rollback-20261210090000-foundation-review-clearances.sql.

begin;

create table if not exists public.foundation_review_clearances (
  clearance_id uuid primary key default gen_random_uuid(),
  workspace_key text not null check (workspace_key ~ '^[A-Za-z0-9_-]{1,80}$'),
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  manifest_digest text not null check (manifest_digest ~ '^sha256:[a-f0-9]{64}$'),
  reason_key text not null check (
    char_length(reason_key) between 1 and 500
    and reason_key ~ '^(CONTRADICTION_CANDIDATE|CONTRADICTION_GROUP_TOO_LARGE|CONTRADICTION_PAIR_BUDGET_EXCEEDED):'
  ),
  decision text not null default 'accepted' check (decision = 'accepted'),
  note text not null check (char_length(btrim(note)) between 8 and 500 and note = btrim(note)),
  actor_user_id uuid not null,
  created_at timestamptz not null default now(),
  constraint foundation_review_clearances_one_per_reason
    unique (workspace_key, collection_id, manifest_digest, reason_key)
);

create index if not exists foundation_review_clearances_candidate_idx
  on public.foundation_review_clearances (workspace_key, collection_id, manifest_digest);

alter table public.foundation_review_clearances enable row level security;

-- No policy is created: nothing in the API roles reads this table. RLS with no policy is the denial of everything else.
revoke all on public.foundation_review_clearances from public, anon, authenticated;
grant select, insert on public.foundation_review_clearances to service_role;

commit;
