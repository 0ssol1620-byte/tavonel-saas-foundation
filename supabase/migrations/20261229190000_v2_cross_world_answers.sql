-- v2 PR-C: the record of a cross-World answer and the evidence it cited.
--
-- NOT applied to the hosted project by this change. No application code reads or writes these tables yet; the flag for
-- the code that will is TAVONEL_CROSS_WORLD_ASK. Proven on PGlite by nextjs/lib/v2-cross-world-migration.test.ts;
-- real Supabase behaviour is NOT ASSESSED.
-- Rollback: supabase/drafts/rollback-20261229190000-v2-cross-world-answers.sql.
--
-- ADDITIVE ONLY: two new tables. Every key starts with workspace_key and a citation carries it, so a citation can never
-- hang under another workspace's answer. RLS is on with no policy and no client grant: only the service role, which may
-- insert, read and delete but never update a saved answer.
--
-- Before anything writes here: query_text is customer text and the citations are derived from customer documents, so
-- source deletion and workspace deletion have to sweep them. That sweep is not part of this change.

begin;

create table if not exists public.cross_world_answers (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  answer_id uuid not null default gen_random_uuid(),
  query_text text not null check (char_length(query_text) between 1 and 4000),
  -- The Worlds that were fanned out to. Empty when the question was refused before any search.
  world_ids_json jsonb not null check (jsonb_typeof(world_ids_json) = 'array'),
  verdict text not null check (verdict in
    ('answered', 'partial', 'conflict', 'juxtaposed', 'abstained', 'needs_disambiguation')),
  -- 8 is MAX_CROSS_WORLD_FANOUT in nextjs/lib/v2-cross-world-verdict.ts.
  fan_out_count integer not null check (fan_out_count between 0 and 8),
  fqu_cost integer not null default 0 check (fqu_cost >= 0),
  created_at timestamptz not null default now(),
  primary key (workspace_key, answer_id),
  constraint cross_world_answers_fan_out_matches_worlds check (
    case when jsonb_typeof(world_ids_json) = 'array'
      then fan_out_count = jsonb_array_length(world_ids_json)
      else false
    end)
);
create index if not exists cross_world_answers_recent_idx
  on public.cross_world_answers (workspace_key, created_at desc);

create table if not exists public.cross_world_answer_citations (
  workspace_key text not null,
  answer_id uuid not null,
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  document_sha256 text not null check (document_sha256 ~ '^[a-f0-9]{64}$'),
  region_id text not null check (char_length(region_id) between 1 and 300),
  page_number integer check (page_number is null or page_number >= 1),
  claim_role text not null check (claim_role in ('support', 'conflict', 'juxtaposed')),
  -- What revalidating the citation after an index rebuild compares against.
  region_text_sha256 text not null check (region_text_sha256 ~ '^[a-f0-9]{64}$'),
  world_revision_id text not null check (char_length(world_revision_id) between 1 and 200),
  index_build_id text not null check (char_length(index_build_id) between 1 and 200),
  primary key (workspace_key, answer_id, collection_id, document_sha256, region_id, claim_role),
  foreign key (workspace_key, answer_id)
    references public.cross_world_answers (workspace_key, answer_id) on delete cascade
);

alter table public.cross_world_answers enable row level security;
alter table public.cross_world_answer_citations enable row level security;
revoke all on public.cross_world_answers from public, anon, authenticated, service_role;
revoke all on public.cross_world_answer_citations from public, anon, authenticated, service_role;
grant select, insert, delete on public.cross_world_answers to service_role;
grant select, insert, delete on public.cross_world_answer_citations to service_role;

commit;
