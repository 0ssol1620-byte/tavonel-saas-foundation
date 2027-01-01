-- Direct-upload succession: "this upload replaces that one".
--
-- A re-uploaded file gets a new document_id, so its compile is a different World and the old one kept answering with
-- no sign that a newer file exists. This table records the link the uploader states. logical_source_id is the first
-- document of the chain, inherited by every later replacement.
--
-- NOT applied to the hosted project by this change. Until it is applied, uploads and reads behave exactly as before:
-- the write reports REPLACEMENT_NOT_RECORDED and the read finds no rows.
-- Rollback: supabase/drafts/rollback-20270101100000-source-replacements.sql.
--
-- ADDITIVE ONLY: one new table. RLS is on with no policy and no client role holds a privilege; every server read must
-- filter on workspace_key. Rows hold identifiers only, no content and no file names. A row is never updated.

begin;

create table if not exists public.foundation_source_replacements (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  document_id uuid not null,
  replaces_document_id uuid not null,
  logical_source_id uuid not null,
  recorded_by uuid not null,
  created_at timestamptz not null default now(),
  primary key (workspace_key, document_id),
  check (document_id <> replaces_document_id),
  check (document_id <> logical_source_id)
);

alter table public.foundation_source_replacements enable row level security;
revoke all on public.foundation_source_replacements from public, anon, authenticated, service_role;
grant select, insert on public.foundation_source_replacements to service_role;

commit;
