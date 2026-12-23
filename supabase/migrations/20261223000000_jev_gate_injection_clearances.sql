-- FILE ONLY: not applied. An operator row says these exact bytes were checked for prompt injection.
-- No row = unknown = no J01/J04 keys are signed.
begin;

create table public.foundation_jev_injection_clearances (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  input_sha256 text not null check (input_sha256 ~ '^[a-f0-9]{64}$'),
  cleared_by text not null check (char_length(cleared_by) between 1 and 200),
  cleared_at timestamptz not null default now(),
  primary key (workspace_key, input_sha256)
);
alter table public.foundation_jev_injection_clearances enable row level security;
revoke all on public.foundation_jev_injection_clearances from public, anon, authenticated, service_role;
grant select on public.foundation_jev_injection_clearances to service_role;

commit;
