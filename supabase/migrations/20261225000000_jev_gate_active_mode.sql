-- Jev gate "active" mode. FILE ONLY: not applied.
-- Apply after 20261213140000_jev_gate_control_plane.sql. It only widens the two
-- mode checks: the config row keeps its value (seeded 'off', cap 0), so applying
-- this changes no behaviour. Turning routing on is a separate operator UPDATE.
begin;

alter table public.foundation_jev_gate_config
  drop constraint foundation_jev_gate_config_mode_check,
  add constraint foundation_jev_gate_config_mode_check
    check (mode in ('off', 'shadow', 'canary', 'active'));

alter table public.foundation_jev_gate_receipts
  drop constraint foundation_jev_gate_receipts_mode_check,
  add constraint foundation_jev_gate_receipts_mode_check
    check (mode in ('shadow', 'canary', 'active'));

commit;
