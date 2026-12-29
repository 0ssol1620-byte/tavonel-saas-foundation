-- v2 PR-A: workspace entity registry and document tags, the join keys a later cross-World query reads.
--
-- NOT applied to the hosted project by this change. No application code reads or writes these tables yet; the flag for
-- the code that will is TAVONEL_ENTITY_REGISTRY. Proven on PGlite by nextjs/lib/v2-entity-registry-migration.test.ts;
-- real Supabase behaviour is NOT ASSESSED.
-- Rollback: supabase/drafts/rollback-20261229041000-v2-entity-registry.sql.
--
-- ADDITIVE ONLY: four new tables. Every key starts with workspace_key and every reference carries it, so a row can
-- never point at another workspace's entity. RLS is on with no policy and no client grant: only the service role.
--
-- Before anything writes here: these rows are derived from customer documents, so source deletion and workspace
-- deletion have to sweep them. That sweep is not part of this change.

begin;

create table if not exists public.registry_entities (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  entity_id uuid not null default gen_random_uuid(),
  canonical_name text not null check (char_length(canonical_name) between 1 and 200),
  entity_type text not null check (entity_type in
    ('organization', 'government_body', 'person', 'product', 'instrument', 'other')),
  status text not null default 'proposed' check (status in ('confirmed', 'proposed', 'ambiguous')),
  created_at timestamptz not null default now(),
  primary key (workspace_key, entity_id)
);

-- One alias or ticker may name several entities; that is what makes a mention ambiguous rather than merged.
create table if not exists public.registry_entity_keys (
  workspace_key text not null,
  entity_id uuid not null,
  scheme text not null check (scheme in ('cik', 'lei', 'isin', 'ticker', 'alias')),
  key_value text not null check (char_length(key_value) between 1 and 200),
  normalized_key text not null check (char_length(normalized_key) between 1 and 200),
  primary key (workspace_key, scheme, normalized_key, entity_id),
  foreign key (workspace_key, entity_id)
    references public.registry_entities (workspace_key, entity_id) on delete cascade,
  constraint registry_entity_keys_identifier_shape check (
    case scheme
      when 'cik' then normalized_key ~ '^[0-9]{10}$'
      when 'lei' then normalized_key ~ '^[A-Z0-9]{18}[0-9]{2}$'
      when 'isin' then normalized_key ~ '^[A-Z]{2}[A-Z0-9]{9}[0-9]$'
      else true
    end)
);
-- A CIK, LEI or ISIN names one entity within a workspace.
create unique index if not exists registry_entity_keys_strong_key
  on public.registry_entity_keys (workspace_key, scheme, normalized_key)
  where scheme in ('cik', 'lei', 'isin');
create index if not exists registry_entity_keys_entity_idx
  on public.registry_entity_keys (workspace_key, entity_id);

create table if not exists public.world_entity_links (
  workspace_key text not null,
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  entity_id uuid not null,
  link_status text not null default 'unknown' check (link_status in ('confirmed', 'proposed', 'unknown')),
  source_evidence_ref text check (source_evidence_ref is null or char_length(source_evidence_ref) between 1 and 300),
  primary key (workspace_key, collection_id, entity_id),
  foreign key (workspace_key, entity_id)
    references public.registry_entities (workspace_key, entity_id) on delete cascade,
  constraint world_entity_links_confirmed_has_evidence check (
    link_status <> 'confirmed' or source_evidence_ref is not null)
);
create index if not exists world_entity_links_entity_idx
  on public.world_entity_links (workspace_key, entity_id);

-- A null column means unknown and must never match a query scoped by it.
create table if not exists public.document_tags (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  collection_id text not null check (collection_id ~ '^collection-[a-f0-9]{32}$'),
  document_sha256 text not null check (document_sha256 ~ '^[a-f0-9]{64}$'),
  issuer_entity_id uuid,
  -- The Period of nextjs/lib/v2-period-model.ts: compared by its dates, never by its label. coalesce() because a
  -- check that evaluates to null would pass a period with a missing date.
  fiscal_period jsonb check (fiscal_period is null or coalesce(
    jsonb_typeof(fiscal_period) = 'object'
    and fiscal_period->>'kind' in ('duration', 'instant', 'event')
    and fiscal_period->>'basis' in ('fiscal', 'calendar', 'event')
    and jsonb_typeof(fiscal_period->'label') = 'string'
    and fiscal_period->>'start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    and fiscal_period->>'endExclusive' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    and fiscal_period->>'start' < fiscal_period->>'endExclusive', false)),
  document_role text check (document_role is null or document_role in
    ('annual_report', 'quarterly_report', 'monthly_revenue', 'policy_statement', 'minutes', 'transcript', 'other')),
  tag_status text not null default 'unknown' check (tag_status in ('confirmed', 'unknown')),
  updated_at timestamptz not null default now(),
  primary key (workspace_key, collection_id, document_sha256),
  -- No cascade: an entity that documents are still tagged with cannot be deleted from under them.
  foreign key (workspace_key, issuer_entity_id)
    references public.registry_entities (workspace_key, entity_id),
  constraint document_tags_confirmed_says_something check (
    tag_status <> 'confirmed' or num_nonnulls(issuer_entity_id, fiscal_period, document_role) > 0)
);
create index if not exists document_tags_issuer_idx
  on public.document_tags (workspace_key, issuer_entity_id);

alter table public.registry_entities enable row level security;
alter table public.registry_entity_keys enable row level security;
alter table public.world_entity_links enable row level security;
alter table public.document_tags enable row level security;

revoke all on public.registry_entities, public.registry_entity_keys, public.world_entity_links, public.document_tags
  from public, anon, authenticated, service_role;
grant select, insert, update, delete
  on public.registry_entities, public.registry_entity_keys, public.world_entity_links, public.document_tags
  to service_role;

commit;
