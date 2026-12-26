# Workflow MCP: ontology draft tools

Four tools on the Workflow MCP (`/api/mcp-workflow`) that let an agent help a person propose changes to
the World schema: the kinds of things that are recorded and the links between them. The read-only MCP
(`/api/mcp`) and the agent proposal MCP (`/api/agent-mcp`) are unchanged.

**A saved draft changes nothing.** No compile reads it, and no tool, route or screen approves or applies
it. That is the fail-closed state: there is no activation path to guard yet.

## Tools

| Tool | Scope | Writes | What it does |
|---|---|---|---|
| `get_ontology_schema` | `ontology:read` | no | The built-in kinds and links, their digest, and which are protected |
| `validate_ontology_draft` | `ontology:read` | no | Checks a list of changes; returns problems and one plain sentence per change |
| `propose_ontology_change` | `ontology:propose` | one row | Saves a valid change list as a draft awaiting a person |
| `get_ontology_draft` | `ontology:read` | no | One draft, or the caller's 20 newest |

`ontology:propose` is a write scope: the person has to tick it at consent.

These four are beside the 18-tool contract (`workflow_tools.json`). The contract's `propose_ontology` and
`preview_ontology_change` take a corpus manifest and still answer `not_supported`.

## How the agent is asked to talk

The tool descriptions ask it to put one or two everyday questions at a time, to give two concrete examples
when a boundary is unclear, to read the review sentences back, and to save only after the person agrees.
This is guidance to the model, not something the server enforces: a draft is not proof that a person
agreed to it.

## Changes

`add_class`, `rename_class`, `remove_class`, `add_relation`, `rename_relation`, `set_relation_ends`,
`remove_relation`; at most 20 per draft, applied in order. The request body limit (8 KiB) also applies.

Rules: names start with a letter and use letters (any language), numbers, spaces, `-` or `_`, up to 80
characters. Names are compared without letter case. A kind still used by a link cannot be removed.
`Document`, `Claim`, `Evidence` and `supported_by` cannot be renamed, removed or re-pointed, so every
claim stays traceable to its source.

To edit a draft, send the full change list again with `replaces_draft_id`. Drafts are never updated.

## Limits and ownership

- A draft belongs to the person and workspace of the token; nobody else can read it through these tools.
- 50 saved drafts per person per 24 hours, plus the request rate class (10 per token and 30 per
  workspace per minute). The daily count is not atomic.
- Saving is audited before the write, like other effect tools. The audit row holds no draft content.
- The schema shown is the built-in vocabulary, not the ontology of one compiled World.

## Turning it on

Default off. All of these are needed:

1. `TAVONEL_WORKFLOW_MCP_ENABLED=true` and the workspace in `TAVONEL_WORKFLOW_MCP_COHORT`.
2. Migration `supabase/migrations/20261225010000_v37_workflow_ontology_drafts.sql` applied, **before** the
   flag is set. Without it the two draft tools answer `ONTOLOGY_STORE_NOT_PROVISIONED` (not retryable; also
   for a missing grant or a refused service key). `ONTOLOGY_STORE_UNAVAILABLE` is a passing database fault.
   Both write one `workflow_mcp_ontology_store_failed` log line with the database status.
3. `TAVONEL_WORKFLOW_MCP_ONTOLOGY_ENABLED=true` (redeploy).

Existing tokens do not gain the new scopes; the person connects again.

To stop: unset the flag and redeploy. The tools answer `not_supported` and saved rows stay. Rollback of the
table (deletes drafts): `supabase/drafts/rollback-20261225010000-v37-workflow-ontology-drafts.sql`.

## Not built

- A screen where a person reviews drafts. Today the draft is read through the agent.
- Applying an approved draft, and a compiler that reads a custom schema.
- A service-role grant row for the new table in `supabase/tests/service_role_grant_matrix.sql` (that file's
  hash is pinned by the collector checks); the grants are asserted in
  `nextjs/lib/workflow-mcp-ontology.migration.test.ts`.
