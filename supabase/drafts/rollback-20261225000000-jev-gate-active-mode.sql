-- Rollback of 20261225000000_jev_gate_active_mode.sql. Sets an 'active' config back
-- to 'off'. Receipts are evidence and are never deleted: once an 'active' receipt
-- exists the receipts check stays wide (only the config can no longer say 'active').
begin;

update public.foundation_jev_gate_config set mode = 'off', updated_at = now()
 where id = 1 and mode = 'active';

alter table public.foundation_jev_gate_config
  drop constraint foundation_jev_gate_config_mode_check,
  add constraint foundation_jev_gate_config_mode_check
    check (mode in ('off', 'shadow', 'canary'));

do $$
begin
  if not exists (select 1 from public.foundation_jev_gate_receipts where mode = 'active') then
    alter table public.foundation_jev_gate_receipts
      drop constraint foundation_jev_gate_receipts_mode_check,
      add constraint foundation_jev_gate_receipts_mode_check
        check (mode in ('shadow', 'canary'));
  end if;
end $$;

commit;
