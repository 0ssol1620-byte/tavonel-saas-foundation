-- Rollback for 20261201200000_v35_workspace_policy_epoch (W35-08d). The timestamp is provisional, like the migration's.
--
-- Not a migration: run by hand, as one transaction, after the site is on a build that no longer registers the epoch reader and with
-- TAVONEL_COMPILE_LEDGER_MODE=off (W35-08c_ROLLBACK_AND_CANARY.md). Dropping the table loses the numbers, and re-applying the migration starts every
-- workspace at 1 again; an approval or an open job bound to a higher number could then match a LATER epoch by accident. So it refuses while any approval
-- is still `issued` or any job intent is unsettled (when the job ledger exists). It touches only objects the migration created.
\set ON_ERROR_STOP on
begin;

do $$
begin
  -- nested, not one boolean: a statement over a table that is not there must never be planned
  if to_regclass('public.foundation_job_approvals') is not null then
    if exists (select 1 from public.foundation_job_approvals where state = 'issued') then raise exception 'rollback_refused_issued_approvals_exist'; end if;
  end if;
  if to_regclass('public.foundation_job_intents') is not null then
    if exists (select 1 from public.foundation_job_intents where settlement is null) then raise exception 'rollback_refused_unsettled_job_intents_exist'; end if;
  end if;
end;
$$;

drop trigger foundation_workspace_policy_epoch_member on public.foundation_workspace_members;
drop trigger foundation_workspace_policy_epoch_workspace_del on public.foundation_workspaces;
drop trigger foundation_workspace_policy_epoch_workspace_ins on public.foundation_workspaces;
drop function public.read_foundation_workspace_policy_epoch(text);
drop function public.bump_foundation_workspace_policy_epoch(text, text);
drop function public.foundation_workspace_policy_epoch_on_member();
drop function public.foundation_workspace_policy_epoch_on_workspace();
drop function public.foundation_workspace_policy_epoch_bump(text, text);
drop table public.foundation_workspace_policy_epochs;
drop function public.foundation_workspace_policy_epoch_guard();

commit;
