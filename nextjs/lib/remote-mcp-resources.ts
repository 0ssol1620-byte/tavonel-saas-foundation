import type { DeveloperScope } from "./developer-contracts";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { canonicalErrorCode } from "./remote-mcp-errors";
import { createStage3Tools } from "./remote-mcp-stage3";
import { StageError, obj, refuse, type Call, type Json, type Principal } from "./remote-mcp-stages";
import { sealClaims, unsealClaims } from "./sealed-claims";
import { createHash } from "node:crypto";

/*
  WO-MCP-3F (R14, blueprint s11.3): MCP Resources, behind TAVONEL_REMOTE_MCP_RESOURCES (exactly "true"; off, the three
  methods below are METHOD_NOT_FOUND exactly as before and `initialize` advertises no resources capability).

    tavonel://workspace/{workspaceRef}/collections/{collectionId}/active-world     the World's revision, clocks and counts
    tavonel://workspace/{workspaceRef}/collections/{collectionId}/compile-status   what is waiting for activation, and when it last settled
    tavonel://workspace/{workspaceRef}/collections/{collectionId}/recent-changes   the last activations, each against the one before

  `workspaceRef` is the 12-hex reference the audit line carries (sha256 of the workspace key), never the key: a URI is
  copied into chats and logs. A URI whose ref is not the caller's own is NOT_FOUND, the same answer as a World that is
  not there, so a ref proves nothing about another tenant.

  A resource is read through the same stage-3 tools (lib/remote-mcp-stage3.ts) over the caller's own bearer, so a
  resource and its tool cannot disagree and every tenant, scope and source-ACL check is the route's. Only the three
  resource kinds above exist; `resources/subscribe` and list-changed notifications are not offered (the capability is
  advertised as `{}`), because a server-initiated message needs a stream this endpoint does not open (JSON response form
  only). A client that wants to learn of a new revision polls get_knowledge_freshness or reads the resource again.

  Contents are data. Every resource body is one JSON document; document-derived labels sit inside named fields.
*/

export const REMOTE_MCP_RESOURCE_KINDS = ["active-world", "compile-status", "recent-changes"] as const;
type Kind = (typeof REMOTE_MCP_RESOURCE_KINDS)[number];
export const RESOURCES_PAGE = 10;
const CURSOR_PURPOSE = "mcp-resources-cursor";
const CURSOR_TTL_MS = 15 * 60 * 1000;
const URI = /^tavonel:\/\/workspace\/([0-9a-f]{12})\/collections\/(collection-[a-f0-9]{32})\/(active-world|compile-status|recent-changes)$/;

/** The scope each resource method needs, or undefined for a method that is not a resource method. A token's scopes do not change. */
export const remoteMcpResourceScope = (method: string): DeveloperScope | null | undefined =>
  method === "resources/list" ? "collections:read" : method === "resources/read" ? "worlds:read" : method === "resources/templates/list" ? null : undefined;

export const isResourceMethod = (method: unknown): method is "resources/list" | "resources/read" | "resources/templates/list" =>
  method === "resources/list" || method === "resources/read" || method === "resources/templates/list";

/** The workspace reference a URI carries: the same 12 hex the audit line uses. */
export const resourceWorkspaceRef = (workspaceKey: string) => createHash("sha256").update(`audit\0${workspaceKey}`).digest("hex").slice(0, 12);

/** `initialize` with the resources capability added; any other answer is returned as it came. */
export function withResourcesCapability(answered: unknown): unknown {
  const reply = answered as { result?: { capabilities?: Record<string, unknown> } } | null;
  const result = reply?.result;
  if (!reply || !result) return answered;
  return { ...reply, result: { ...result, capabilities: { ...(result.capabilities ?? {}), resources: {} } } };
}

const uriFor = (ref: string, world: string, kind: Kind) => `tavonel://workspace/${ref}/collections/${world}/${kind}`;
const TITLES: Record<Kind, { name: string; description: string }> = {
  "active-world": { name: "Active World", description: "The World's active revision, its four clocks and how many objects, relations and evidence regions it holds." },
  "compile-status": { name: "Compile status", description: "Whether a newer candidate is waiting for activation, and when the World was last processed, reviewed and activated." },
  "recent-changes": { name: "Recent changes", description: "The World's most recent activations, each with its size against the revision before it." },
};

export function createResourcesHandler(input: { call: Call; principal: Principal | null; key: Buffer | null; now?: () => number }) {
  const { call, principal, key } = input;
  const now = input.now ?? Date.now;
  const { tools, readWorld } = createStage3Tools(input);

  const sealCursor = (offset: number) => sealClaims(CURSOR_PURPOSE, { v: 1, w: principal!.workspaceKey, a: principal!.authorizationRevision, exp: now() + CURSOR_TTL_MS, o: offset }, key!);
  function openCursor(raw: unknown): number {
    if (raw === undefined) return 0;
    const claims = typeof raw === "string" && raw.length <= 4200 ? unsealClaims(CURSOR_PURPOSE, raw, key!) : null;
    if (claims === null || claims.v !== 1 || claims.w !== principal!.workspaceKey || !Number.isSafeInteger(claims.o) || (claims.o as number) < 0 || !Number.isFinite(claims.exp)) {
      return refuse("INPUT_INVALID: cursor is not a page cursor for this call");
    }
    if ((claims.exp as number) < now() || claims.a !== principal!.authorizationRevision) refuse("REVISION_EXPIRED: the cursor belongs to an earlier session; call without cursor to requery");
    return claims.o as number;
  }

  const body = (value: Json, uri: string) => ({ contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value) }] });

  async function read(uri: string): Promise<Json> {
    const match = URI.exec(uri);
    // A malformed URI, a foreign workspace ref and an unknown kind are one answer: nothing here says which part was wrong about a tenant.
    if (!match || match[1] !== resourceWorkspaceRef(principal!.workspaceKey) || !COLLECTION_ID_PATTERN.test(match[2]!)) return refuse("NOT_FOUND: no such resource");
    const world = match[2]!, kind = match[3] as Kind;
    if (kind === "recent-changes") return body(await tools.list_recent_changes!({ world_id: world }), uri);
    const freshness = await tools.get_knowledge_freshness!({ world_id: world });
    if (kind === "compile-status") {
      return body({
        kind: "compile_status", world_id: world, resolved_revision: freshness.resolved_revision,
        candidate_awaiting_activation: freshness.candidate_awaiting_activation, candidate_manifest_digest: freshness.candidate_manifest_digest,
        processed_at: freshness.processed_at, reviewed_at: freshness.reviewed_at, activated_at: freshness.activated_at,
        jobs: "not_recorded_for_world", job_status_tool: "get_compile_status",
      }, uri);
    }
    const model = await readWorld(world, null);
    return body({
      kind: "active_world", world_id: world, resolved_revision: model.world.manifestDigest, status: model.world.status,
      revision: model.world.revision.state === "read" ? model.world.revision.value : null, freshness,
      counts: { objects: model.objects.length, relations: model.relations.length, evidence: model.evidence.length, versions: model.history.length },
    }, uri);
  }

  async function list(raw: unknown): Promise<Json> {
    const params = obj(raw) ?? {};
    for (const name of Object.keys(params)) if (name !== "cursor") refuse(`INPUT_INVALID: resources/list has no argument "${name}"`);
    const offset = openCursor(params.cursor);
    const payload = obj(await call({ method: "GET", path: "/api/v1/collections" }));
    const rows = Array.isArray(payload?.collections) ? payload.collections as unknown[] : null;
    if (payload?.code !== "COLLECTIONS_LISTED" || !rows) return refuse("API_SUCCESS_SCHEMA_INVALID: list_worlds");
    const worlds = rows.map((row) => obj(row)?.collectionId).filter((id): id is string => typeof id === "string" && COLLECTION_ID_PATTERN.test(id)).sort();
    const ref = resourceWorkspaceRef(principal!.workspaceKey);
    const page = worlds.slice(offset, offset + RESOURCES_PAGE);
    return {
      resources: page.flatMap((world) => REMOTE_MCP_RESOURCE_KINDS.map((kind) => ({ uri: uriFor(ref, world, kind), name: `${TITLES[kind].name} (${world})`, description: TITLES[kind].description, mimeType: "application/json" }))),
      ...(offset + RESOURCES_PAGE < worlds.length ? { nextCursor: sealCursor(offset + RESOURCES_PAGE) } : {}),
    };
  }

  const templates = (): Json => ({
    resourceTemplates: REMOTE_MCP_RESOURCE_KINDS.map((kind) => ({
      uriTemplate: `tavonel://workspace/${resourceWorkspaceRef(principal!.workspaceKey)}/collections/{collectionId}/${kind}`,
      name: TITLES[kind].name, description: TITLES[kind].description, mimeType: "application/json",
    })),
  });

  /** The reply for one resources/* message, or null when the message is not one (the caller then lets the next layer answer). */
  return async function resources(message: unknown): Promise<unknown> {
    const { id, method, params } = (obj(message) ?? {}) as { id?: unknown; method?: unknown; params?: unknown };
    if (!isResourceMethod(method)) return null;
    try {
      if (!principal) refuse("AUTH_REQUIRED: resources need a token");
      if (!key) refuse("REMOTE_MCP_NOT_CONFIGURED: the cursor sealing key is not set on this server");
      if (method === "resources/templates/list") return { jsonrpc: "2.0", id, result: templates() };
      if (method === "resources/list") return { jsonrpc: "2.0", id, result: await list(params) };
      const args = obj(params);
      if (!args || typeof args.uri !== "string" || args.uri.length > 300 || Object.keys(args).some((name) => name !== "uri")) refuse("INPUT_INVALID: resources/read takes exactly one uri");
      return { jsonrpc: "2.0", id, result: await read(args!.uri as string) };
    } catch (error) {
      // A refusal is a JSON-RPC error with the machine code in error.data.code; only a constant-coded message of this module's own travels.
      const text = error instanceof StageError || (error instanceof Error && /^(API_|INPUT_|NOT_FOUND|REVISION_|UNSUPPORTED|DELIVERY_|REMOTE_MCP_)/.test(error.message)) ? error.message : "TOOL_FAILED";
      const code = canonicalErrorCode(text);
      return { jsonrpc: "2.0", id, error: { code: code === "NOT_FOUND" ? -32002 : code === "INVALID_INPUT" ? -32602 : -32603, message: text.split(":")[0]!, data: { code } } };
    }
  };
}
