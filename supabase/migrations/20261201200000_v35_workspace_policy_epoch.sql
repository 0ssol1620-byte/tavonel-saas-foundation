-- W35-08d: the workspace POLICY EPOCH, the source of truth the compile money ledger reads (nextjs/lib/workspace-policy-epoch.ts).
--
-- PROMOTED to supabase/migrations by W35-08e (it was a draft in W35-08d): final timestamp 20261201200000, after 20261201100000_v35_operation_approvals and
-- the (renumbered) workflow audit/rate migration. Never applied by its author to any hosted database; proven against an in-process PostgreSQL (PGlite) and a
-- throwaway local PostgreSQL 17 (the full migration chain, twice) by nextjs/lib/workspace-policy-epoch*.test.ts and W35-08e's evidence. Real Supabase
-- behaviour (its role setup, PostgREST, schema cache) is NOT ASSESSED. The rollback stays in supabase/drafts/rollback-20261201200000-v35-workspace-policy-epoch.sql.
-- MUST be applied to a project BEFORE TAVONEL_COMPILE_LEDGER_MODE is set to shadow or enforce there (without it the reader answers null for every workspace).
--
-- WHY. A job approval is bound to "the workspace's policy epoch" (compile-job-approval.ts `policyEpoch`); the job authority compares it with the CURRENT epoch
-- at every unit and at completion, and a different number revokes ("Permissions changed since you approved"). Before this file the tree had no workspace-level
-- epoch at all: only `foundation_workspace_members.authorization_revision`, which is per MEMBER. This file adds one number per workspace that only ever goes up.
--
-- WHAT BUMPS IT (every bump is one atomic upsert, so concurrent bumps never lose a step):
--   * a member is added, removed, or has role / state / accepted_at / revoked_at changed (trigger on foundation_workspace_members);
--   * the workspace row is deleted (the epoch row is KEPT, so a re-created workspace key continues upwards: no ABA);
--   * the policy owner calls public.bump_foundation_workspace_policy_epoch(workspace_key, reason) in the SAME transaction as any other change that must
--     invalidate approvals (plan limit, spending policy, source grant). No such table exists in the tree today; nothing calls it yet.
-- WHAT DOES NOT: reads. The only reader is public.read_foundation_workspace_policy_epoch, which writes nothing.
--
-- ADDITIVE ONLY: one new table, six new functions, three new triggers (on two existing tables; they only WRITE to the new table). No existing object is
-- altered or dropped. Re-applicable (create-if-absent / create-or-replace / drop-trigger-if-exists-then-create).
--
-- Access: none for any client role. RLS is on with no policy and no table privilege is granted; service_role reaches the data only through the two
-- security-definer functions (the convention of foundation_job_* and foundation_router_shadow_traces). Tenant scope = the workspace_key argument, exact match.
begin;

create table if not exists public.foundation_workspace_policy_epochs (
  workspace_key text primary key check (workspace_key <> '' and char_length(workspace_key) <= 128),
  epoch bigint not null default 1 check (epoch >= 1),
  last_reason text not null default 'workspace_created' check (char_length(last_reason) between 1 and 120),
  bumped_at timestamptz not null default clock_timestamp()
);
alter table public.foundation_workspace_policy_epochs enable row level security;
revoke all on public.foundation_workspace_policy_epochs from public, anon, authenticated, service_role;

-- The number only goes up, the key never changes, and a row is never deleted (a deleted-then-recreated key must not start again at 1).
create or replace function public.foundation_workspace_policy_epoch_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'POLICY_EPOCH_ROWS_ARE_KEPT' using errcode = 'P0001'; end if;
  if new.workspace_key is distinct from old.workspace_key then raise exception 'POLICY_EPOCH_KEY_IMMUTABLE' using errcode = 'P0001'; end if;
  if new.epoch <= old.epoch then raise exception 'POLICY_EPOCH_NOT_MONOTONIC' using errcode = 'P0001'; end if;
  return new;
end;
$$;
drop trigger if exists foundation_workspace_policy_epoch_guard on public.foundation_workspace_policy_epochs;
create trigger foundation_workspace_policy_epoch_guard before update or delete on public.foundation_workspace_policy_epochs
  for each row execute function public.foundation_workspace_policy_epoch_guard();

-- The one write path. A missing row is created at 2 (a reader that saw "no row" saw null, never 1).
create or replace function public.foundation_workspace_policy_epoch_bump(p_workspace_key text, p_reason text)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_epoch bigint;
begin
  insert into public.foundation_workspace_policy_epochs as t (workspace_key, epoch, last_reason)
    values (p_workspace_key, 2, p_reason)
  on conflict (workspace_key) do update set epoch = t.epoch + 1, last_reason = excluded.last_reason, bumped_at = clock_timestamp()
  returning t.epoch into v_epoch;
  return v_epoch;
end;
$$;

-- The policy owner's entry point: only for a workspace that exists.
create or replace function public.bump_foundation_workspace_policy_epoch(p_workspace_key text, p_reason text)
returns bigint language plpgsql security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_reason is null or btrim(p_reason) = '' or char_length(p_reason) > 120 then raise exception 'POLICY_EPOCH_BUMP_INPUT_INVALID' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.foundation_workspaces w where w.workspace_key = p_workspace_key) then raise exception 'POLICY_EPOCH_WORKSPACE_UNKNOWN' using errcode = 'P0001'; end if;
  return public.foundation_workspace_policy_epoch_bump(p_workspace_key, p_reason);
end;
$$;

-- The one reader. NULL when there is no row (an unknown workspace has no epoch); never a default.
create or replace function public.read_foundation_workspace_policy_epoch(p_workspace_key text)
returns bigint language sql stable security definer set search_path = '' as $$
  select e.epoch from public.foundation_workspace_policy_epochs e where e.workspace_key = p_workspace_key;
$$;

-- ---- triggers on the two existing tables (they only write to the new table) ---------------------------------------------------------------------

create or replace function public.foundation_workspace_policy_epoch_on_workspace()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    insert into public.foundation_workspace_policy_epochs (workspace_key, epoch, last_reason) values (new.workspace_key, 1, 'workspace_created')
    on conflict (workspace_key) do nothing;
    return new;
  end if;
  perform public.foundation_workspace_policy_epoch_bump(old.workspace_key, 'workspace_deleted');
  return old;
end;
$$;

create or replace function public.foundation_workspace_policy_epoch_on_member()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform public.foundation_workspace_policy_epoch_bump(new.workspace_key, 'member_added');
  elsif tg_op = 'DELETE' then
    perform public.foundation_workspace_policy_epoch_bump(old.workspace_key, 'member_removed');
  elsif new.role is distinct from old.role or new.state is distinct from old.state
     or new.accepted_at is distinct from old.accepted_at or new.revoked_at is distinct from old.revoked_at then
    perform public.foundation_workspace_policy_epoch_bump(new.workspace_key, 'member_changed');
  end if;
  return null;
end;
$$;

drop trigger if exists foundation_workspace_policy_epoch_workspace_ins on public.foundation_workspaces;
create trigger foundation_workspace_policy_epoch_workspace_ins after insert on public.foundation_workspaces
  for each row execute function public.foundation_workspace_policy_epoch_on_workspace();
drop trigger if exists foundation_workspace_policy_epoch_workspace_del on public.foundation_workspaces;
create trigger foundation_workspace_policy_epoch_workspace_del after delete on public.foundation_workspaces
  for each row execute function public.foundation_workspace_policy_epoch_on_workspace();
drop trigger if exists foundation_workspace_policy_epoch_member on public.foundation_workspace_members;
create trigger foundation_workspace_policy_epoch_member after insert or update or delete on public.foundation_workspace_members
  for each row execute function public.foundation_workspace_policy_epoch_on_member();

-- Existing workspaces get their row (epoch 1) so the reader answers for them. Idempotent.
insert into public.foundation_workspace_policy_epochs (workspace_key, epoch, last_reason)
select w.workspace_key, 1, 'backfill' from public.foundation_workspaces w
on conflict (workspace_key) do nothing;

-- ---- access ---------------------------------------------------------------------------------------------------------------------------------

revoke all on function public.foundation_workspace_policy_epoch_guard() from public, anon, authenticated, service_role;
revoke all on function public.foundation_workspace_policy_epoch_bump(text, text) from public, anon, authenticated, service_role;
revoke all on function public.foundation_workspace_policy_epoch_on_workspace() from public, anon, authenticated, service_role;
revoke all on function public.foundation_workspace_policy_epoch_on_member() from public, anon, authenticated, service_role;
revoke all on function public.bump_foundation_workspace_policy_epoch(text, text) from public, anon, authenticated, service_role;
revoke all on function public.read_foundation_workspace_policy_epoch(text) from public, anon, authenticated, service_role;
grant execute on function public.bump_foundation_workspace_policy_epoch(text, text) to service_role;
grant execute on function public.read_foundation_workspace_policy_epoch(text) to service_role;

commit;
