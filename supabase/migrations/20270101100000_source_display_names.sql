-- s59 P1-3b: the file name an uploader chose to send with the confirmation, so a citation can name the file.
--
-- DRAFT. NOT applied to the hosted project by this change. Until it is applied the write fails quietly and every read
-- finds no name: uploads and answers are what they were.
--
-- PRIVACY: a file name is customer content and may carry personal data. /privacy and /subprocessors must disclose
-- that it is stored and returned to connected agents BEFORE this is applied.
--
-- ADDITIVE ONLY: one new table, one new function, two new triggers (one on the new table, one on
-- source_deletion_tombstones). No existing table, column or function changes. RLS is on with no policy and no client
-- role holds a privilege; every server read filters on workspace_key. A row is never updated.
-- A deletion request removes the name at once (trigger); removing the admission (workspace reset) cascades.
-- Rollback: supabase/drafts/rollback-20270101100000-source-display-names.sql.

begin;

create table if not exists public.foundation_source_display_names (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,32}$'),
  document_id uuid not null,
  display_filename text not null check (char_length(display_filename) between 1 and 160
    and display_filename !~ '[[:cntrl:]/\\]'),
  created_at timestamptz not null default now(),
  primary key (workspace_key, document_id),
  foreign key (workspace_key, document_id)
    references public.foundation_intake_admissions (workspace_key, document_id) on delete cascade
);

alter table public.foundation_source_display_names enable row level security;
revoke all on public.foundation_source_display_names from public, anon, authenticated, service_role;
grant select, insert on public.foundation_source_display_names to service_role;

-- One function for both triggers. On a tombstone: forget the name. On an insert: refuse a name for a deleted source,
-- under the lock the deletion request holds, so a confirmation racing a deletion cannot leave the name behind.
create or replace function public.guard_source_display_name()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'source_deletion_tombstones' then
    delete from public.foundation_source_display_names
     where workspace_key = new.workspace_key and document_id = new.document_id;
    return new;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation-intake:' || new.workspace_key, 0));
  if exists (select 1 from public.source_deletion_tombstones t
              where t.workspace_key = new.workspace_key and t.document_id = new.document_id) then
    return null;
  end if;
  return new;
end;
$$;

revoke all on function public.guard_source_display_name() from public, anon, authenticated, service_role;

drop trigger if exists source_display_name_refuse_deleted on public.foundation_source_display_names;
create trigger source_display_name_refuse_deleted
  before insert on public.foundation_source_display_names
  for each row execute function public.guard_source_display_name();

drop trigger if exists source_display_name_forget_deleted on public.source_deletion_tombstones;
create trigger source_display_name_forget_deleted
  after insert on public.source_deletion_tombstones
  for each row execute function public.guard_source_display_name();

commit;
