-- Rollback for migration 20261208090000_v36_workflow_plans_and_ontology (W36-11 activation).
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied.
-- The ordinary way to stop using these tables is to unset TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED and
-- TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED and redeploy: every route that reads them answers 404, and the
-- rows stay. Run this file only after that, when the tables themselves are to be gone.
--
-- It refuses, and changes nothing, while any of the three tables holds a row. A plan row is a promise about a
-- price a person was shown, and an answer row is a person's attributed statement about their own ontology;
-- deleting either is destructive and needs a recorded backup first. The operator exports the three tables,
-- records the backup in the campaign ledger, deletes the rows, and only then runs this file.
--
-- A missing object stops the rollback (no existence guards on the drops): this is not a script to run twice.
-- Afterwards the catalog fingerprint (nextjs/scripts/db/catalog-fingerprints.sql) equals the one of the chain
-- ending before this migration, because the indexes and constraints leave with their tables.
--
-- Recording it: this file deliberately does not edit supabase_migrations.schema_migrations. After it commits,
-- the operator deletes the migration's version row in the same session and writes the version, the time and
-- who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.v36_compile_plans)
     or exists (select 1 from public.v36_ontology_questions)
     or exists (select 1 from public.v36_ontology_answers) then
    raise exception 'rollback_refused_v36_workflow_rows_exist';
  end if;
end;
$$;

-- Answers first: they reference questions, and each other through `supersedes`.
drop table public.v36_ontology_answers;
drop table public.v36_ontology_questions;
drop table public.v36_compile_plans;

commit;
