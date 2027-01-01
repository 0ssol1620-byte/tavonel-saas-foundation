import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { READ_ONLY_TOOL_ANNOTATIONS } from "@/public/developer/tavonel-mcp.mjs";
import { remoteMcpWorkspaceRef } from "./remote-mcp";
import { content, obj, refuse, strictArgs, type Call, type Handle, type Json } from "./remote-mcp-stages";

/*
  The read-only tool discover_sources, served only while TAVONEL_REMOTE_MCP_DISCOVER is exactly "true" (lib/remote-mcp.ts).

  It reads GET /api/v1/discovery with the caller's own bearer, so scope, plan, tenant and member source scope are the
  route's. The result is copied key by key from the names below, then sealed with a discovery_id: an HMAC over the expiry
  and the caller's workspace, user and authorization revision. The id carries none of those three -- they are only in the
  signature -- so it names nobody, and it stops verifying for another workspace or user, after a membership change, or
  after 15 minutes. It grants nothing: it says only that this server showed this caller a summary recently.
*/

export const DISCOVER_TOOL_NAME = "discover_sources";
export const DISCOVERY_TTL_MS = 15 * 60 * 1000;
export const DISCOVERY_REQUEST = { method: "GET", path: "/api/v1/discovery" } as const;

export type DiscoveryBinding = { workspaceKey: string; userId: string; authorizationRevision: number };

const ID = /^dsc_([A-Za-z0-9_-]{16,200})\.([A-Za-z0-9_-]{43})$/;
const DATA_NOTICE = "COUNTS_ONLY_NO_NAMES_OR_CONTENT";

const mac = (payload: string, binding: DiscoveryBinding, key: Buffer) => {
  // A label of its own, so this key cannot be confused with the sealing key it is derived from.
  const own = createHash("sha256").update("tavonel-discovery-v1\0").update(key).digest();
  return createHmac("sha256", own).update(JSON.stringify([payload, binding.workspaceKey, binding.userId, binding.authorizationRevision])).digest();
};

export function issueDiscoveryId(binding: DiscoveryBinding, key: Buffer, now = Date.now()): { discovery_id: string; expires_at: string } {
  const exp = now + DISCOVERY_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ v: 1, exp, n: randomBytes(9).toString("base64url") })).toString("base64url");
  return { discovery_id: `dsc_${payload}.${mac(payload, binding, key).toString("base64url")}`, expires_at: new Date(exp).toISOString() };
}

/** True only for an unexpired id this server issued to exactly this workspace, user and authorization revision. */
export function verifyDiscoveryId(id: string, binding: DiscoveryBinding, key: Buffer, now = Date.now()): boolean {
  const match = ID.exec(id);
  if (!match) return false;
  const signature = Buffer.from(match[2]!, "base64url");
  const expected = mac(match[1]!, binding, key);
  // The encoded text too: base64url spells one signature more than one way.
  if (expected.toString("base64url") !== match[2] || signature.length !== expected.length || !timingSafeEqual(signature, expected)) return false;
  try {
    const claims = JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8")) as { v?: unknown; exp?: unknown };
    return claims.v === 1 && typeof claims.exp === "number" && claims.exp > now;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------- the schema */

const COUNT = { type: "integer", minimum: 0 } as const;
const REASONS = { type: "object", additionalProperties: COUNT } as const;
const strict = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false }) as const;
const counts = (...names: string[]) => strict(Object.fromEntries(names.map((name) => [name, COUNT])));

const SUMMARY_PROPERTIES = {
  sources: strict({
    total: COUNT,
    status: counts("sanitized", "ocr_ready", "operator_review", "refused", "stored"),
    size_buckets: counts("under_1_mb", "from_1_to_10_mb", "from_10_to_50_mb", "from_50_mb", "unknown"),
    lifecycle: counts("current", "version_ambiguous", "awaiting_preparation", "refused"),
    ocr: strict({ with_ocr_output: COUNT, without_ocr_output: COUNT, held_for_review: COUNT, review_reasons: REASONS }),
    refusal_reasons: REASONS,
  }),
  worlds: strict({
    readable_active_worlds: COUNT,
    sources_in_an_active_world: COUNT,
    sources_not_in_an_active_world: COUNT,
    scan_complete: { type: "boolean" },
  }),
  listing_complete: { type: "boolean" },
};

export const DISCOVER_TOOL_DEFINITION = {
  name: DISCOVER_TOOL_NAME,
  title: "Summarize the sources in this workspace",
  description:
    "Counts the sources you may list: by processing status, size, lifecycle and OCR signal, and how many an active World " +
    "already covers. Counts only: no file names, paths, ids, digests or document text. When listing_complete or " +
    "worlds.scan_complete is false the counts are partial; say so. Returns a discovery_id that expires in 15 minutes. " +
    "Needs documents:read. A token limited to Worlds cannot use this tool. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: strict({
    ...SUMMARY_PROPERTIES,
    discovery_id: { type: "string" },
    expires_at: { type: "string" },
    data_notice: { type: "string", const: DATA_NOTICE },
  }),
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
} as const;

type Schema = { properties?: Record<string, Schema>; additionalProperties?: unknown };

/** Only what the schema names travels, at every depth; a reason map keeps constant-shaped codes with counts. */
function pick(value: unknown, schema: Schema): unknown {
  const record = obj(value);
  if (schema.properties) {
    if (!record) return refuse("API_SUCCESS_SCHEMA_INVALID: discover_sources");
    return Object.fromEntries(Object.entries(schema.properties).map(([key, child]) => [key, pick(record[key], child)]));
  }
  if (schema.additionalProperties) {
    return Object.fromEntries(Object.entries(record ?? {}).filter(([key, count]) => /^[A-Z][A-Z_]{2,63}$/.test(key) && Number.isSafeInteger(count)));
  }
  if (typeof value !== "number" && typeof value !== "boolean") return refuse("API_SUCCESS_SCHEMA_INVALID: discover_sources");
  return value;
}

/** What an issue leaves in the log: the redacted workspace ref and counts, never the id. The POST's own audit line and row name the tool. */
export type DiscoveryAudit = { event: "remote_mcp_discovery_issued"; workspaceRef: string | null; sources: number; expiresAt: string };
const logIssued = (record: DiscoveryAudit) => {
  try { console.info(JSON.stringify(record)); } catch { /* an audit line never breaks an answer */ }
};

export function createDiscoverFacade(input: {
  handle: Handle; call: Call; principal: DiscoveryBinding | null; key: Buffer | null; audit?: (record: DiscoveryAudit) => void; now?: () => number;
}): Handle {
  const { handle, call, principal, key } = input;
  const audit = input.audit ?? logIssued;

  async function run(raw: unknown): Promise<Json> {
    strictArgs(raw, DISCOVER_TOOL_NAME, []);
    if (!principal) refuse("AUTH_REQUIRED: this tool needs a token");
    // No secret, no id: never an unsigned one.
    if (!key) refuse("REMOTE_MCP_NOT_CONFIGURED: discovery is unavailable");
    let payload: unknown;
    try {
      payload = await call({ ...DISCOVERY_REQUEST });
    } catch (error) {
      if (error instanceof Error && /^API_ERROR_403: ACCESS_DENIED\b/.test(error.message)) {
        refuse("ACCESS_DENIED: discover_sources is not available to a token limited to Worlds");
      }
      throw error;
    }
    const summary = pick(payload, { properties: SUMMARY_PROPERTIES as unknown as Record<string, Schema> }) as Json;
    const issued = issueDiscoveryId(principal!, key!, input.now?.() ?? Date.now());
    audit({
      event: "remote_mcp_discovery_issued", workspaceRef: remoteMcpWorkspaceRef(principal!.workspaceKey),
      sources: (summary.sources as { total: number }).total, expiresAt: issued.expires_at,
    });
    return { ...summary, ...issued, data_notice: DATA_NOTICE };
  }

  return async function discover(message: unknown) {
    const { id, method, params } = (obj(message) ?? {}) as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } };
    if (method === "tools/list") {
      const answered = obj(await handle(message));
      const result = obj(answered?.result);
      return answered && Array.isArray(result?.tools)
        ? { ...answered, result: { ...result, tools: [...result.tools, DISCOVER_TOOL_DEFINITION] } } : answered;
    }
    if (method !== "tools/call" || params?.name !== DISCOVER_TOOL_NAME) return handle(message);
    try {
      return { jsonrpc: "2.0", id, result: content(await run(params.arguments)) };
    } catch (error) {
      // Only a constant-coded message travels, as in the other layers.
      const text = error instanceof Error ? error.message : "";
      const reason = /^(API_|INPUT_|AUTH_|ACCESS_DENIED|REMOTE_MCP_)/.test(text) ? text : "TOOL_FAILED";
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: reason }], isError: true } };
    }
  };
}
