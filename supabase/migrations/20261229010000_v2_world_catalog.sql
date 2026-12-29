-- World catalog and World sets: the tables behind World discovery (v2 router foundation).
--
-- NOT applied to the hosted project by this change. Applying it alone turns nothing on: no code reads or writes these
-- tables yet, and the router stays behind TAVONEL_WORLD_ROUTER.
-- Rollback: supabase/drafts/rollback-20261229010000-v2-world-catalog.sql.
--
-- ADDITIVE ONLY: three new tables. RLS is on with no policy and no client role holds a privilege, so only the service
-- role reaches them; every server read must filter on workspace_key and on what the user may see.
--
-- world_catalog is a rebuildable summary, so world_set_members does not reference it: rebuilding the catalog must not
-- empty a user's sets. A member with no catalog row is simply not listed. None of the three tables is covered by the
-- source-deletion sweeper yet; whatever first writes them has to add that.

begin;

create table if not exists public.world_catalog (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  title text not null check (char_length(title) between 1 and 300),
  issuer_summary text not null default '' check (char_length(issuer_summary) <= 1000),
  period_summary text not null default '' check (char_length(period_summary) <= 500),
  doc_count integer not null default 0 check (doc_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (workspace_key, collection_id)
);

create table if not exists public.world_sets (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  world_set_id uuid not null default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  description text not null default '' check (char_length(description) <= 2000),
  created_at timestamptz not null default now(),
  primary key (workspace_key, world_set_id)
);

-- The composite key keeps a membership inside the workspace that owns the set.
create table if not exists public.world_set_members (
  workspace_key text not null,
  world_set_id uuid not null,
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  added_at timestamptz not null default now(),
  primary key (workspace_key, world_set_id, collection_id),
  foreign key (workspace_key, world_set_id)
    references public.world_sets (workspace_key, world_set_id) on delete cascade
);
create index if not exists world_set_members_collection_idx
  on public.world_set_members (workspace_key, collection_id);

alter table public.world_catalog enable row level security;
alter table public.world_sets enable row level security;
alter table public.world_set_members enable row level security;
revoke all on public.world_catalog, public.world_sets, public.world_set_members
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.world_catalog, public.world_sets, public.world_set_members
  to service_role;

commit;
