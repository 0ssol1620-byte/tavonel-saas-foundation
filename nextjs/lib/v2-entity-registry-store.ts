/*
  Supabase/PostgREST repository for the v2 entity registry and document tags (migration 20261229041000).

  Every function refuses with V2_STORE_DISABLED, before any I/O, unless TAVONEL_ENTITY_REGISTRY is exactly `true`.
  Nothing imports this module yet.

  The deterministic gate: a `confirmed` world link or document tag is only written when `resolveEntity` answers
  `confirmed` from a CIK, LEI or ISIN. A ticker or a name is at most `proposed`, and an embedding neighbour goes
  through `proposeWorldEntityCandidate`, which cannot write anything else.

  Workspace isolation is enforced here. Narrowing to what a member may see is the CALLER's job.
  Before a route writes through this: source and workspace deletion have to sweep these four tables.
*/

import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { entityRegistryEnabled } from "./v2-entity-registry-config";
import {
  normalizeEntityKey,
  resolveEntity,
  STRONG_SCHEMES,
  type EntityKeyScheme,
  type EntityMention,
  type EntityStatus,
  type RegistryEntity,
  type RegistryEntityKey,
  type Resolution,
} from "./v2-entity-resolution";
import { parsePeriod, type Period } from "./v2-period-model";
import {
  change,
  fail,
  insert,
  selectAll,
  UUID_PATTERN,
  v2Transport,
  validWorkspace,
  type V2Request,
  type V2Result,
  type V2StoreOptions,
} from "./v2-postgrest";

export const ENTITY_TYPES = ["organization", "government_body", "person", "product", "instrument", "other"] as const;
export const DOCUMENT_ROLES = [
  "annual_report", "quarterly_report", "monthly_revenue", "policy_statement", "minutes", "transcript", "other",
] as const;

export type EntityType = (typeof ENTITY_TYPES)[number];
export type DocumentRole = (typeof DOCUMENT_ROLES)[number];
export type LinkStatus = "confirmed" | "proposed" | "unknown";

export type WorldEntityLink = {
  collectionId: string;
  entityId: string;
  linkStatus: LinkStatus;
  sourceEvidenceRef: string | null;
};

export type DocumentTag = {
  collectionId: string;
  documentSha256: string;
  issuerEntityId: string | null;
  fiscalPeriod: Period | null;
  documentRole: DocumentRole | null;
  tagStatus: "confirmed" | "unknown";
};

export type DocumentTagInput = {
  collectionId: string;
  documentSha256: string;
  /** How the document names its issuer; stored only if it resolves to `confirmed`. */
  issuer?: EntityMention;
  fiscalPeriod?: unknown;
  documentRole?: DocumentRole;
  /** Who supplied the period and role. Unstated is treated as a model. */
  source?: "person" | "source_metadata" | "model";
};

type EntityRow = { entity_id: string; canonical_name: string; status: EntityStatus };
type KeyRow = { entity_id: string; scheme: EntityKeyScheme; normalized_key: string };
type LinkRow = { collection_id: string; entity_id: string; link_status: LinkStatus; source_evidence_ref: string | null };
type TagRow = {
  collection_id: string;
  document_sha256: string;
  issuer_entity_id: string | null;
  fiscal_period: unknown;
  document_role: DocumentRole | null;
  tag_status: "confirmed" | "unknown";
};

const SHA256 = /^[a-f0-9]{64}$/;
const text = (value: string, max: number) => value.length >= 1 && value.length <= max;

function open(workspaceKey: string, options: V2StoreOptions): V2Result<V2Request> {
  if (!entityRegistryEnabled((options.env ?? process.env) as NodeJS.ProcessEnv)) return fail("V2_STORE_DISABLED");
  if (!validWorkspace(workspaceKey)) return fail("V2_STORE_INPUT_INVALID");
  return v2Transport(options);
}

const toEntity = (row: EntityRow): RegistryEntity => ({ entityId: row.entity_id, canonicalName: row.canonical_name, status: row.status });
const toLink = (row: LinkRow): WorldEntityLink => ({
  collectionId: row.collection_id, entityId: row.entity_id, linkStatus: row.link_status, sourceEvidenceRef: row.source_evidence_ref,
});
const toTag = (row: TagRow): DocumentTag => ({
  collectionId: row.collection_id,
  documentSha256: row.document_sha256,
  issuerEntityId: row.issuer_entity_id,
  fiscalPeriod: parsePeriod(row.fiscal_period),
  documentRole: row.document_role,
  tagStatus: row.tag_status,
});

/** A new entity is always `proposed`; `confirmRegistryEntity` is the only way up. */
export async function createRegistryEntity(
  workspaceKey: string,
  input: { canonicalName: string; entityType: EntityType },
  options: V2StoreOptions = {},
): Promise<V2Result<RegistryEntity>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const name = input.canonicalName.trim();
  if (!text(name, 200) || !ENTITY_TYPES.includes(input.entityType)) return fail("V2_STORE_INPUT_INVALID");
  const written = await insert<EntityRow>(request.value, "registry_entities", {
    workspace_key: workspaceKey, canonical_name: name, entity_type: input.entityType, status: "proposed",
  });
  if (!written.ok) return written;
  return written.value[0] ? { ok: true, value: toEntity(written.value[0]) } : fail("V2_STORE_FAILED");
}

/** Confirms an entity that holds a CIK, LEI or ISIN. A ticker or name alone never does. */
export async function confirmRegistryEntity(
  workspaceKey: string,
  entityId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<RegistryEntity>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  if (!UUID_PATTERN.test(entityId)) return fail("V2_STORE_INPUT_INVALID");
  const where = { workspace_key: `eq.${workspaceKey}`, entity_id: `eq.${entityId}` };
  const strong = await selectAll<KeyRow>(request.value, "registry_entity_keys", {
    ...where, select: "entity_id,scheme,normalized_key", scheme: `in.(${STRONG_SCHEMES.join(",")})`,
    order: "scheme.asc,normalized_key.asc",
  });
  if (!strong.ok) return strong;
  if (strong.value.length === 0) return fail("V2_STORE_INPUT_INVALID");
  const written = await change<EntityRow>(request.value, "PATCH", "registry_entities", where, { status: "confirmed" });
  if (!written.ok) return written;
  return written.value[0] ? { ok: true, value: toEntity(written.value[0]) } : fail("V2_STORE_INPUT_INVALID");
}

/** Adds one identifier or alias. A CIK, LEI or ISIN another entity holds is a conflict, never a move. */
export async function addRegistryEntityKey(
  workspaceKey: string,
  input: { entityId: string; scheme: EntityKeyScheme; value: string },
  options: V2StoreOptions = {},
): Promise<V2Result<RegistryEntityKey>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const value = input.value.trim();
  const normalized = normalizeEntityKey(input.scheme, value);
  if (!UUID_PATTERN.test(input.entityId) || !normalized || !text(value, 200)) return fail("V2_STORE_INPUT_INVALID");
  const written = await insert<KeyRow>(request.value, "registry_entity_keys", {
    workspace_key: workspaceKey, entity_id: input.entityId, scheme: input.scheme, key_value: value, normalized_key: normalized,
  }, { conflict: "workspace_key,scheme,normalized_key,entity_id", onDuplicate: "ignore" });
  if (!written.ok) return written;
  return { ok: true, value: { entityId: input.entityId, scheme: input.scheme, normalizedKey: normalized } };
}

async function loadRegistry(
  request: V2Request,
  workspaceKey: string,
): Promise<V2Result<{ entities: RegistryEntity[]; keys: RegistryEntityKey[] }>> {
  const scope = { workspace_key: `eq.${workspaceKey}` };
  const [entities, keys] = await Promise.all([
    selectAll<EntityRow>(request, "registry_entities", { ...scope, select: "entity_id,canonical_name,status", order: "entity_id.asc" }),
    selectAll<KeyRow>(request, "registry_entity_keys", {
      ...scope, select: "entity_id,scheme,normalized_key", order: "scheme.asc,normalized_key.asc,entity_id.asc",
    }),
  ]);
  if (!entities.ok) return entities;
  if (!keys.ok) return keys;
  return {
    ok: true,
    value: {
      entities: entities.value.map(toEntity),
      keys: keys.value.map((row) => ({ entityId: row.entity_id, scheme: row.scheme, normalizedKey: row.normalized_key })),
    },
  };
}

// ponytail: reads the whole workspace registry (refuses past 10k rows) because canonical names are normalised in JS.
// A stored normalised name column is the upgrade when a registry gets that large.
export async function resolveWorkspaceEntity(
  workspaceKey: string,
  mention: EntityMention,
  options: V2StoreOptions = {},
): Promise<V2Result<Resolution>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const registry = await loadRegistry(request.value, workspaceKey);
  if (!registry.ok) return registry;
  return { ok: true, value: resolveEntity(mention, registry.value.entities, registry.value.keys) };
}

/**
 * Links a World to the entity `mention` resolves to. `confirmed` needs a confirmed resolution and an evidence
 * reference; an ambiguous or unknown mention writes nothing. A `proposed` write never replaces an existing link.
 */
export async function linkWorldEntity(
  workspaceKey: string,
  input: { collectionId: string; mention: EntityMention; sourceEvidenceRef?: string },
  options: V2StoreOptions = {},
): Promise<V2Result<{ resolution: Resolution; written: LinkStatus | null }>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const ref = input.sourceEvidenceRef?.trim() || null;
  if (!COLLECTION_ID_PATTERN.test(input.collectionId) || (ref && !text(ref, 300))) return fail("V2_STORE_INPUT_INVALID");
  const resolved = await resolveWorkspaceEntity(workspaceKey, input.mention, options);
  if (!resolved.ok) return resolved;
  const resolution = resolved.value;
  if (resolution.entityId === null) return { ok: true, value: { resolution, written: null } };
  const status: LinkStatus = resolution.outcome === "confirmed" && ref ? "confirmed" : "proposed";
  const written = await insert<LinkRow>(request.value, "world_entity_links", {
    workspace_key: workspaceKey, collection_id: input.collectionId, entity_id: resolution.entityId,
    link_status: status, source_evidence_ref: ref,
  }, { conflict: "workspace_key,collection_id,entity_id", onDuplicate: status === "confirmed" ? "merge" : "ignore" });
  if (!written.ok) return written;
  return { ok: true, value: { resolution, written: written.value.length > 0 ? status : null } };
}

/** The only path for an embedding neighbour: a `proposed` link, and never over an existing one. */
export async function proposeWorldEntityCandidate(
  workspaceKey: string,
  input: { collectionId: string; entityId: string },
  options: V2StoreOptions = {},
): Promise<V2Result<{ written: boolean }>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  if (!COLLECTION_ID_PATTERN.test(input.collectionId) || !UUID_PATTERN.test(input.entityId)) return fail("V2_STORE_INPUT_INVALID");
  const written = await insert<LinkRow>(request.value, "world_entity_links", {
    workspace_key: workspaceKey, collection_id: input.collectionId, entity_id: input.entityId,
    link_status: "proposed", source_evidence_ref: null,
  }, { conflict: "workspace_key,collection_id,entity_id", onDuplicate: "ignore" });
  return written.ok ? { ok: true, value: { written: written.value.length > 0 } } : written;
}

export async function listWorldEntityLinks(
  workspaceKey: string,
  collectionId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<WorldEntityLink[]>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  if (!COLLECTION_ID_PATTERN.test(collectionId)) return fail("V2_STORE_INPUT_INVALID");
  const rows = await selectAll<LinkRow>(request.value, "world_entity_links", {
    workspace_key: `eq.${workspaceKey}`, collection_id: `eq.${collectionId}`,
    select: "collection_id,entity_id,link_status,source_evidence_ref", order: "entity_id.asc",
  });
  return rows.ok ? { ok: true, value: rows.value.map(toLink) } : rows;
}

/**
 * Writes one document's tags as a whole row. It is `confirmed` only when it says something, its period and role came
 * from a person or the source, and any named issuer resolved to `confirmed`. An `unknown` write never replaces a
 * `confirmed` row. `written: null` means a confirmed row was left as it was.
 */
export async function saveDocumentTag(
  workspaceKey: string,
  input: DocumentTagInput,
  options: V2StoreOptions = {},
): Promise<V2Result<{ written: DocumentTag | null }>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const period = input.fiscalPeriod === undefined ? null : parsePeriod(input.fiscalPeriod);
  if (
    !COLLECTION_ID_PATTERN.test(input.collectionId) || !SHA256.test(input.documentSha256)
    || (input.fiscalPeriod !== undefined && !period)
    || (input.documentRole !== undefined && !DOCUMENT_ROLES.includes(input.documentRole))
  ) return fail("V2_STORE_INPUT_INVALID");

  let issuer: string | null = null;
  if (input.issuer) {
    const resolved = await resolveWorkspaceEntity(workspaceKey, input.issuer, options);
    if (!resolved.ok) return resolved;
    if (resolved.value.outcome === "confirmed") issuer = resolved.value.entityId;
  }
  const role = input.documentRole ?? null;
  const fromModel = input.source !== "person" && input.source !== "source_metadata";
  const saysWhoFor = period !== null || role !== null;
  const confirmed = (input.issuer ? issuer !== null : true) && (saysWhoFor ? !fromModel : issuer !== null);
  const status = confirmed ? "confirmed" : "unknown";
  const key = { workspace_key: workspaceKey, collection_id: input.collectionId, document_sha256: input.documentSha256 };
  const values = {
    issuer_entity_id: issuer, fiscal_period: period, document_role: role, tag_status: status,
    updated_at: new Date().toISOString(),
  };
  const conflict = "workspace_key,collection_id,document_sha256";

  if (!confirmed) {
    const patched = await change<TagRow>(request.value, "PATCH", "document_tags", {
      workspace_key: `eq.${workspaceKey}`, collection_id: `eq.${input.collectionId}`,
      document_sha256: `eq.${input.documentSha256}`, tag_status: "eq.unknown",
    }, values);
    if (!patched.ok) return patched;
    if (patched.value[0]) return { ok: true, value: { written: toTag(patched.value[0]) } };
  }
  const written = await insert<TagRow>(request.value, "document_tags", { ...key, ...values },
    { conflict, onDuplicate: confirmed ? "merge" : "ignore" });
  if (!written.ok) return written;
  return { ok: true, value: { written: written.value[0] ? toTag(written.value[0]) : null } };
}

export async function listDocumentTags(
  workspaceKey: string,
  collectionId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<DocumentTag[]>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  if (!COLLECTION_ID_PATTERN.test(collectionId)) return fail("V2_STORE_INPUT_INVALID");
  const rows = await selectAll<TagRow>(request.value, "document_tags", {
    workspace_key: `eq.${workspaceKey}`, collection_id: `eq.${collectionId}`,
    select: "collection_id,document_sha256,issuer_entity_id,fiscal_period,document_role,tag_status",
    order: "document_sha256.asc",
  });
  return rows.ok ? { ok: true, value: rows.value.map(toTag) } : rows;
}
