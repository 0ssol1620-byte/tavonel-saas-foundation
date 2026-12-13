-- Jev gate admission facts (K2 CDR wiring, 2026-12-13). FILE ONLY in this
-- commit: not applied. Apply after 20261213140000_jev_gate_control_plane.sql
-- (which this does not modify, so the K1 rehearsal of that migration is
-- unaffected) and before any allowlist row is enabled for the gate.
--
-- Admission facts live on the per-workspace allowlist row and are read by
-- foundation from the DB only (JevGateStore.readAdmissionFacts). The CDR
-- worker never asserts consent / transfer / sensitivity in its dispatch
-- request; it only names the workspace and document. Every column defaults
-- to the refusing value, so an existing or newly inserted allowlist row
-- admits nothing until an operator records all three facts explicitly:
-- consent_granted AND external_transfer_allowed AND sensitivity = 'public'
-- (evaluateAdmission in nextjs/lib/jev-gate-control-plane.ts).
begin;

alter table public.foundation_jev_gate_allowlist
  add column consent_granted boolean not null default false,
  add column external_transfer_allowed boolean not null default false,
  add column sensitivity text not null default 'unknown'
    check (sensitivity in ('public', 'private', 'sensitive', 'unknown'));

comment on column public.foundation_jev_gate_allowlist.consent_granted is
  'Tenant consent for external processing; default false = gate refuses.';
comment on column public.foundation_jev_gate_allowlist.external_transfer_allowed is
  'External transfer allowed for this workspace; default false = gate refuses.';
comment on column public.foundation_jev_gate_allowlist.sensitivity is
  'Source sensitivity; only public admits, default unknown = gate refuses.';

commit;
