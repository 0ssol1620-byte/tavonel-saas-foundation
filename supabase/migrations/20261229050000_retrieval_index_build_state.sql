-- Progress and lease of a chunked retrieval-index build, one row per compile run
-- (docs/adr/ADR-incremental-multi-doc-world-compile.md §2b; nextjs/lib/v2-retrieval-index-resumer.ts).
--
-- Additive: no existing table, function or grant changes, and no code reads or writes it yet.
--
-- The row is derived working state. It goes with its compile run (on delete cascade), so source
-- deletion and the founder test reset need no entry of their own, and no role is granted DELETE.
-- The compile run stays `running` while the row is `pending` or `building`, so no query reads a
-- partial index.
begin;

create table public.retrieval_index_build_state (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  run_id text not null check (run_id ~ '^retrieval-run-[a-f0-9]{32}$'),
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  -- {"planDigest": "sha256:...", "nextOffset": n}: refused if the plan it was made from changed.
  cursor jsonb not null check (
    jsonb_typeof(cursor) = 'object'
    and coalesce(cursor ->> 'planDigest' ~ '^sha256:[a-f0-9]{64}$', false)
    and coalesce(jsonb_typeof(cursor -> 'nextOffset') = 'number', false)
  ),
  total_units integer not null check (total_units >= 0),
  completed_units integer not null default 0,
  batch_size integer not null check (batch_size between 1 and 1000),
  lease_owner text check (lease_owner is null or char_length(lease_owner) between 1 and 200),
  lease_expires_at timestamptz,
  state text not null default 'pending' check (state in ('pending', 'building', 'ready', 'failed')),
  error_code text check (error_code is null or char_length(error_code) between 1 and 200),
  -- Consecutive turns that have not moved the cursor.
  attempts integer not null default 0 check (attempts >= 0),
  updated_at timestamptz not null default now(),
  primary key (workspace_key, run_id),
  foreign key (workspace_key, run_id)
    references public.foundation_retrieval_compile_runs (workspace_key, run_id)
    on delete cascade,
  check (completed_units between 0 and total_units),
  check ((lease_owner is null) = (lease_expires_at is null)),
  check (state <> 'ready' or (completed_units = total_units and lease_owner is null)),
  check (state <> 'failed' or error_code is not null)
);

alter table public.retrieval_index_build_state enable row level security;

revoke all on public.retrieval_index_build_state from public, anon, authenticated, service_role;
grant select, insert, update on public.retrieval_index_build_state to service_role;

commit;
