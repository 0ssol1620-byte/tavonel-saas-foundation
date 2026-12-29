-- Rollback for migration 20261229100000_v2_entity_registry.
--
-- Not a migration: run by hand, after TAVONEL_ENTITY_REGISTRY is unset. Dropping the tables DELETES every registry
-- entity, link and document tag, including the ones a person confirmed, so export them first if anyone still needs
-- them. A missing table stops the rollback (no `if exists`).
\set ON_ERROR_STOP on
begin;

drop table public.document_tags;
drop table public.world_entity_links;
drop table public.registry_entity_keys;
drop table public.registry_entities;

commit;
