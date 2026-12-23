-- Rollback for migration 20261223000000_jev_gate_injection_clearances. Not a migration: run by hand.
-- Unset TAVONEL_JEV_GATE_WORKER_CONTRACT first (a missing table already reads as "not cleared").
begin;
drop table public.foundation_jev_injection_clearances;
commit;
