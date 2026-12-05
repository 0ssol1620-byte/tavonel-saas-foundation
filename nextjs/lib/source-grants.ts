import { createHash, randomBytes } from "node:crypto";
import { normalizeClientLabel } from "./agent-grants";
import { CONNECT_CONSENT_TEXT_VERSION } from "./connect/consent";
import {
  ROUTE_POLICIES, SHARE_WITH_AGENT_LEVELS, SOURCE_GRANT_ACTIONS,
  type RoutePolicy, type ShareWithAgent, type SourceGrantAction,
} from "./connect/contracts";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  WO-CN-05 — source grants, the Bridge credential and device login (design 4.1, 4.3; threat T-6, T-9, T-11).
  Server half of migration 20261201000000. Every export goes through a security-definer RPC (the four tables have no table grant and
  deny-all RLS), never throws, and answers `{ ok: false, code }` for any store answer it cannot read. A malformed argument is refused
  before the store is asked, so a bad value can never become a database error.

  What a grant is: what one person lets one computer's Bridge do -- actions, how many files, bytes and credits, until when, whether
  anything may leave the computer, and what the person's AI assistant may see. It is not an agent grant. Its credential is `tvnl_brg_`,
  stored only as a sha256, shown once, to the device that polls, and accepted only by lib/bridge-auth.ts on the ingest routes.

  Nothing here decides who may call it: the routes check the flag, the cohort and the session; the RPCs re-check membership.
*/

export const DEVICE_LOGIN_TTL_SECONDS = 600;
/** Polls closer together than this are told to slow down. */
export const DEVICE_POLL_INTERVAL_SECONDS = 5;
/** The credential lives this long at most, and never past the grant. Rotation is a later work order. Start value, uncalibrated. */
export const BRIDGE_CREDENTIAL_TTL_SECONDS = 30 * 86_400;
/** A grant ends within this many days of being allowed. Start value, uncalibrated. */
export const SOURCE_GRANT_MAX_DAYS = 90;
export const SOURCE_GRANT_LIST_LIMIT = 100;

/** The HTTP status of each failure. Exhaustive: a new code fails to compile until it has one. */
export const SOURCE_GRANT_STATUS = {
  UNAVAILABLE: 503,
  INPUT_INVALID: 400,
  RATE_LIMITED: 429,
  NOT_FOUND: 404,
  DEVICE_CODE_EXPIRED: 410,
  DEVICE_CODE_USED: 409,
  DEVICE_LOGIN_DENIED: 403,
  GRANT_REVOKED: 401,
  GRANT_EXPIRED: 401,
  TRIAL_LOCAL_ONLY: 402,
  GRANT_LIMIT_REACHED: 409,
  AUTHORIZATION_CHANGED_RETRY: 403,
  CONNECTION_ROLE_REQUIRED: 403,
} as const;
export type SourceGrantCode = keyof typeof SOURCE_GRANT_STATUS;
type Failure = { ok: false; code: SourceGrantCode };
const fail = (code: SourceGrantCode): Failure => ({ ok: false, code });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const ROOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROFILE_ID = /^[a-z][a-z0-9_]{0,31}$/;
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const isTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

type RpcAnswer = { ok: true; body: unknown } | { ok: false; message: string };
/** One RPC call. Every failure -- transport, timeout, non-JSON body -- comes back as a value, never a throw. */
async function rpc(name: string, args: Record<string, unknown>): Promise<RpcAnswer | null> {
  const config = readSupabaseAdminConfig();
  if (!config) return null;
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
    const text = await response.text();
    const body: unknown = text === "" ? null : JSON.parse(text);
    if (!response.ok) return { ok: false, message: isRecord(body) && typeof body.message === "string" ? body.message : "" };
    return { ok: true, body };
  } catch {
    return { ok: false, message: "" };
  }
}

// ---- tokens and codes ------------------------------------------------------------------------------------------------------

export const BRIDGE_TOKEN_PATTERN = /^tvnl_brg_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;

/** A fresh Bridge token and the sha256 that is all the store ever keeps of it. The form is inside the hash: it cannot be relabelled. */
export function mintBridgeToken() {
  const prefix = randomBytes(9).toString("base64url");
  const token = `tvnl_brg_${prefix}_${randomBytes(32).toString("base64url")}`;
  return { prefix, token, sha256: sha256Hex(token) };
}
export const bridgeTokenSha256 = (token: string): string | null => (BRIDGE_TOKEN_PATTERN.test(token) ? sha256Hex(token) : null);

/** No vowels and no look-alikes, so a code read aloud or from a phone cannot spell a word or be mistaken. 27 symbols, 8 of them. */
const USER_CODE_ALPHABET = "BCDFGHJKMNPQRSTVWXZ23456789";
const USER_CODE = new RegExp(`^[${USER_CODE_ALPHABET}]{8}$`);
export function mintUserCode(): string {
  const limit = 256 - (256 % USER_CODE_ALPHABET.length);
  let out = "";
  while (out.length < 8) {
    for (const byte of randomBytes(16)) {
      if (byte < limit && out.length < 8) out += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}
/** What the person typed, as stored: upper case, no spaces or dash. Null when it is not a code. */
export function normalizeUserCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 32) return null;
  const compact = raw.toUpperCase().replace(/[\s-]/g, "");
  return USER_CODE.test(compact) ? compact : null;
}
const userCodeSha256 = (normalized: string) => sha256Hex(`tvnl_user_code:${normalized}`);
const deviceCodeSha256 = (deviceCode: string) => sha256Hex(`tvnl_device_code:${deviceCode}`);

// ---- device login: start and poll (the Bridge; no session) ----------------------------------------------------------------

export type DeviceLoginStarted = {
  ok: true;
  deviceCode: string;
  userCode: string;
  expiresInSeconds: number;
  intervalSeconds: number;
  /** A path on TAVONEL's own origin; the Bridge joins it to the origin it was configured with. */
  verificationPath: "/connect/device";
};

export async function startDeviceLogin(input: { deviceLabel: unknown }): Promise<DeviceLoginStarted | Failure> {
  const deviceLabel = normalizeClientLabel(input.deviceLabel);
  if (!deviceLabel) return fail("INPUT_INVALID");
  const deviceCode = randomBytes(32).toString("base64url");
  const userCode = mintUserCode();
  const answer = await rpc("start_foundation_device_login", {
    p_device_code_sha256: deviceCodeSha256(deviceCode),
    p_user_code_sha256: userCodeSha256(normalizeUserCode(userCode)!),
    p_device_label: deviceLabel,
    p_ttl_seconds: DEVICE_LOGIN_TTL_SECONDS,
  });
  if (answer === null) return fail("UNAVAILABLE");
  if (!answer.ok) return fail(answer.message.includes("device_login_busy") ? "RATE_LIMITED" : "UNAVAILABLE");
  if (!isRecord(answer.body) || !isId(answer.body.loginId) || !isTime(answer.body.expiresAt)) return fail("UNAVAILABLE");
  return { ok: true, deviceCode, userCode, expiresInSeconds: DEVICE_LOGIN_TTL_SECONDS, intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS, verificationPath: "/connect/device" };
}

/** What a device learns when its login was allowed. `token` exists in this one answer and nowhere else. */
export type DeviceLoginApproved = {
  ok: true;
  status: "approved";
  token: string;
  grantId: string;
  expiresAt: string;
  validUntil: string;
  actions: readonly SourceGrantAction[];
  routePolicy: RoutePolicy;
  shareWithAgent: ShareWithAgent;
  envelope: { maxFiles: number; maxTotalBytes: number; maxCredits: number; maxCreditsPerPlan: number };
};
export type DeviceLoginWaiting = { ok: true; status: "pending" | "slow_down"; intervalSeconds: number };

export async function pollDeviceLogin(input: { deviceCode: unknown }): Promise<DeviceLoginApproved | DeviceLoginWaiting | Failure> {
  if (typeof input.deviceCode !== "string" || !DEVICE_CODE.test(input.deviceCode)) return fail("INPUT_INVALID");
  // Minted before the call and thrown away unless the store says approved: the RPC stores only its hash, once.
  const minted = mintBridgeToken();
  const answer = await rpc("poll_foundation_device_login", {
    p_device_code_sha256: deviceCodeSha256(input.deviceCode),
    p_key_prefix: minted.prefix,
    p_token_sha256: minted.sha256,
    p_credential_ttl_seconds: BRIDGE_CREDENTIAL_TTL_SECONDS,
    p_min_interval_seconds: DEVICE_POLL_INTERVAL_SECONDS,
  });
  if (answer === null) return fail("UNAVAILABLE");
  if (!answer.ok) {
    if (answer.message.includes("device_code_used")) return fail("DEVICE_CODE_USED");
    if (answer.message.includes("device_code_invalid")) return fail("DEVICE_CODE_EXPIRED");
    return fail("UNAVAILABLE");
  }
  const body = answer.body;
  if (!isRecord(body)) return fail("UNAVAILABLE");
  switch (body.status) {
    case "pending":
    case "slow_down":
      return { ok: true, status: body.status, intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS };
    case "denied": return fail("DEVICE_LOGIN_DENIED");
    case "expired": return fail("DEVICE_CODE_EXPIRED");
    case "revoked": return fail("GRANT_REVOKED");
    case "approved": {
      const actions = Array.isArray(body.actions) ? body.actions : null;
      if (!isId(body.grantId) || !isTime(body.expiresAt) || !isTime(body.validUntil) || actions === null
        || !actions.every((a) => (SOURCE_GRANT_ACTIONS as readonly unknown[]).includes(a))
        || !(ROUTE_POLICIES as readonly unknown[]).includes(body.routePolicy)
        || !(SHARE_WITH_AGENT_LEVELS as readonly unknown[]).includes(body.shareWithAgent)
        || !isCount(body.maxFiles) || !isCount(body.maxTotalBytes) || !isCount(body.maxCredits) || !isCount(body.maxCreditsPerPlan)) {
        return fail("UNAVAILABLE");
      }
      return {
        ok: true, status: "approved", token: minted.token, grantId: body.grantId, expiresAt: body.expiresAt, validUntil: body.validUntil,
        actions: actions as SourceGrantAction[], routePolicy: body.routePolicy as RoutePolicy, shareWithAgent: body.shareWithAgent as ShareWithAgent,
        envelope: { maxFiles: body.maxFiles, maxTotalBytes: body.maxTotalBytes, maxCredits: body.maxCredits, maxCreditsPerPlan: body.maxCreditsPerPlan },
      };
    }
    default: return fail("UNAVAILABLE");
  }
}

// ---- device login: the person's decision (a signed-in owner or administrator) ---------------------------------------------

export type EnvelopeInput = {
  actions: unknown;
  roots: unknown;
  excludeProfiles: unknown;
  maxFiles: unknown;
  maxTotalBytes: unknown;
  maxCredits: unknown;
  maxCreditsPerPlan: unknown;
  validUntil: unknown;
  routePolicy: unknown;
  shareWithAgent: unknown;
  autoApprovePlans: unknown;
  /** The version of the fixed consent text the person was shown; must be the current one. */
  consentTextVersion: unknown;
  /** Required `true` when shareWithAgent is more than counts: the person's separate yes to that sentence. */
  shareConsent?: unknown;
};

const MAX_FILES = 100_000;
const MAX_BYTES = 2 ** 40;
const MAX_CREDITS = 10_000_000;

type ParsedEnvelope = {
  actions: SourceGrantAction[];
  roots: string[];
  excludeProfiles: string[];
  maxFiles: number;
  maxTotalBytes: number;
  maxCredits: number;
  maxCreditsPerPlan: number;
  validUntil: string;
  routePolicy: RoutePolicy;
  shareWithAgent: ShareWithAgent;
  autoApprovePlans: boolean;
  consent: Record<string, unknown>;
};

const intIn = (value: unknown, min: number, max: number): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
const idList = (value: unknown, pattern: RegExp, max: number): string[] | null =>
  Array.isArray(value) && value.length <= max && value.every((v) => typeof v === "string" && pattern.test(v)) && new Set(value).size === value.length ? (value as string[]) : null;

/** Every bound the table enforces, checked here first so a bad request is a 400 and never a database error. Null when anything is off. */
export function parseEnvelope(input: EnvelopeInput, trial: boolean, now: Date): ParsedEnvelope | null {
  const actions = Array.isArray(input.actions) && input.actions.length >= 1 && new Set(input.actions).size === input.actions.length
    && input.actions.every((a) => (SOURCE_GRANT_ACTIONS as readonly unknown[]).includes(a)) ? (input.actions as SourceGrantAction[]) : null;
  const roots = idList(input.roots ?? [], ROOT_ID, 32);
  const excludeProfiles = idList(input.excludeProfiles ?? [], PROFILE_ID, 32);
  const maxFiles = intIn(input.maxFiles, 1, MAX_FILES);
  const maxTotalBytes = intIn(input.maxTotalBytes, 1, MAX_BYTES);
  const maxCredits = intIn(input.maxCredits, 0, MAX_CREDITS);
  const maxCreditsPerPlan = intIn(input.maxCreditsPerPlan, 0, MAX_CREDITS);
  const routePolicy = (ROUTE_POLICIES as readonly unknown[]).includes(input.routePolicy) ? (input.routePolicy as RoutePolicy) : null;
  const shareWithAgent = (SHARE_WITH_AGENT_LEVELS as readonly unknown[]).includes(input.shareWithAgent) ? (input.shareWithAgent as ShareWithAgent) : null;
  const validUntilMs = typeof input.validUntil === "string" ? Date.parse(input.validUntil) : NaN;
  if (!actions || !roots || !excludeProfiles || maxFiles === null || maxTotalBytes === null || maxCredits === null || maxCreditsPerPlan === null
    || !routePolicy || !shareWithAgent || input.autoApprovePlans !== false || !Number.isFinite(validUntilMs)
    || typeof input.validUntil !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(input.validUntil)) return null;
  // A plan that approves itself needs the person's recorded yes to exactly that, and the fixed consent text has no sentence for it yet (CN-08 adds it):
  // until then true is refused here and by the store (CHECK and approve function), so no caller can store it.
  const nowMs = now.getTime();
  if (validUntilMs <= nowMs + 60_000 || validUntilMs > nowMs + SOURCE_GRANT_MAX_DAYS * 86_400_000) return null;
  if (maxCreditsPerPlan > maxCredits) return null;
  const sendsFiles = actions.includes("upload_for_processing");
  // A grant that keeps everything on the computer sends nothing and spends nothing; a free evaluation gets only that.
  if (routePolicy === "local_only" && (sendsFiles || maxCredits !== 0)) return null;
  if (trial && (sendsFiles || routePolicy !== "local_only")) return null;
  // Cloud routes need the action that sends content; a cloud-allowed grant without it could never use its route.
  if (routePolicy === "cloud_allowed" && !sendsFiles && maxCredits !== 0) return null;
  // Consent: the current fixed text, and a separate yes whenever the assistant may see more than counts (design 4.4; T-13).
  if (input.consentTextVersion !== CONNECT_CONSENT_TEXT_VERSION) return null;
  if (shareWithAgent !== "aggregates" && input.shareConsent !== true) return null;
  const recordedAt = now.toISOString();
  const records: Record<string, unknown>[] = [{ kind: "bridge_login", textVersion: CONNECT_CONSENT_TEXT_VERSION, shareLevel: null, recordedAt }];
  if (shareWithAgent !== "aggregates") records.push({ kind: "share_with_agent", textVersion: CONNECT_CONSENT_TEXT_VERSION, shareLevel: shareWithAgent, recordedAt });
  return {
    actions, roots, excludeProfiles, maxFiles, maxTotalBytes, maxCredits, maxCreditsPerPlan, validUntil: new Date(validUntilMs).toISOString(),
    routePolicy, shareWithAgent, autoApprovePlans: input.autoApprovePlans, consent: { textVersion: CONNECT_CONSENT_TEXT_VERSION, records },
  };
}

export type DeviceLoginDecision =
  | { ok: true; status: "approved"; grantId: string; validUntil: string }
  | { ok: true; status: "denied" };

export async function decideDeviceLogin(input: {
  workspaceKey: string;
  userId: string;
  authorizationRevision: number;
  /** The session's access source is a free evaluation. */
  trial: boolean;
  userCode: unknown;
  decision: unknown;
  envelope?: EnvelopeInput;
  now?: Date;
}): Promise<DeviceLoginDecision | Failure> {
  const now = input.now ?? new Date();
  const code = normalizeUserCode(input.userCode);
  if (!WORKSPACE_KEY.test(String(input.workspaceKey)) || !isId(input.userId) || !Number.isSafeInteger(input.authorizationRevision)
    || input.authorizationRevision < 1 || !Number.isFinite(now.getTime()) || code === null
    || (input.decision !== "allow" && input.decision !== "deny")) return fail("INPUT_INVALID");
  let envelope: ParsedEnvelope | null = null;
  if (input.decision === "allow") {
    envelope = input.envelope ? parseEnvelope(input.envelope, input.trial, now) : null;
    if (envelope === null) {
      // A trial that asked to send files is told why, not that the request was malformed.
      const wantsUpload = Array.isArray(input.envelope?.actions) && (input.envelope?.actions as unknown[]).includes("upload_for_processing");
      return fail(input.trial && wantsUpload ? "TRIAL_LOCAL_ONLY" : "INPUT_INVALID");
    }
  }
  const answer = await rpc("approve_foundation_device_login", {
    p_workspace_key: input.workspaceKey,
    p_actor_user_id: input.userId,
    p_authorization_revision: input.authorizationRevision,
    p_user_code_sha256: userCodeSha256(code),
    p_decision: input.decision,
    p_trial: input.trial,
    p_actions: envelope?.actions ?? [],
    p_root_ids: envelope?.roots ?? [],
    p_exclude_profiles: envelope?.excludeProfiles ?? [],
    p_max_files: envelope?.maxFiles ?? 1,
    p_max_total_bytes: envelope?.maxTotalBytes ?? 1,
    p_max_credits: envelope?.maxCredits ?? 0,
    p_max_credits_per_plan: envelope?.maxCreditsPerPlan ?? 0,
    p_valid_until: envelope?.validUntil ?? new Date(now.getTime() + 3_600_000).toISOString(),
    p_route_policy: envelope?.routePolicy ?? "local_only",
    p_share_with_agent: envelope?.shareWithAgent ?? "aggregates",
    p_auto_approve: envelope?.autoApprovePlans ?? false,
    p_consent: envelope?.consent ?? {},
  });
  if (answer === null) return fail("UNAVAILABLE");
  if (!answer.ok) {
    const m = answer.message;
    if (m.includes("device_code_used")) return fail("DEVICE_CODE_USED");
    if (m.includes("device_code_expired") || m.includes("device_code_invalid")) return fail("DEVICE_CODE_EXPIRED");
    if (m.includes("api_key_authorization_changed")) return fail("AUTHORIZATION_CHANGED_RETRY");
    if (m.includes("source_grant_role_required")) return fail("CONNECTION_ROLE_REQUIRED");
    if (m.includes("source_grant_trial_local_only")) return fail("TRIAL_LOCAL_ONLY");
    if (m.includes("source_grant_limit")) return fail("GRANT_LIMIT_REACHED");
    if (m.includes("source_grant_request_invalid")) return fail("INPUT_INVALID");
    return fail("UNAVAILABLE");
  }
  const body = answer.body;
  if (isRecord(body) && body.status === "denied") return { ok: true, status: "denied" };
  if (!isRecord(body) || body.status !== "approved" || !isId(body.grantId) || !isTime(body.validUntil)) return fail("UNAVAILABLE");
  return { ok: true, status: "approved", grantId: body.grantId, validUntil: body.validUntil };
}

// ---- the person's list, revoke, and the kill switch ------------------------------------------------------------------------

/** What a person sees of one of their grants. No token, no hash, no prefix. */
export type SourceGrantView = {
  grantId: string;
  deviceLabel: string;
  actions: readonly SourceGrantAction[];
  routePolicy: RoutePolicy;
  shareWithAgent: ShareWithAgent;
  autoApprovePlans: boolean;
  validUntil: string;
  envelope: { maxFiles: number; maxTotalBytes: number; maxCredits: number; maxCreditsPerPlan: number };
  used: { files: number; totalBytes: number; credits: number };
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  live: boolean;
};

function parseGrantView(value: unknown): SourceGrantView | null {
  if (!isRecord(value) || !isId(value.grantId) || typeof value.deviceLabel !== "string" || !isTime(value.validUntil) || !isTime(value.createdAt)
    || !Array.isArray(value.actions) || !value.actions.every((a) => (SOURCE_GRANT_ACTIONS as readonly unknown[]).includes(a))
    || !(ROUTE_POLICIES as readonly unknown[]).includes(value.routePolicy) || !(SHARE_WITH_AGENT_LEVELS as readonly unknown[]).includes(value.shareWithAgent)
    || typeof value.autoApprovePlans !== "boolean" || typeof value.live !== "boolean"
    || !isCount(value.maxFiles) || !isCount(value.maxTotalBytes) || !isCount(value.maxCredits) || !isCount(value.maxCreditsPerPlan)
    || !isCount(value.usedFiles) || !isCount(value.usedTotalBytes) || !isCount(value.usedCredits)) return null;
  const revokedAt = value.revokedAt === null ? null : isTime(value.revokedAt) ? value.revokedAt : undefined;
  const lastUsedAt = value.lastUsedAt === null || value.lastUsedAt === undefined ? null : isTime(value.lastUsedAt) ? value.lastUsedAt : undefined;
  if (revokedAt === undefined || lastUsedAt === undefined) return null;
  return {
    grantId: value.grantId, deviceLabel: value.deviceLabel, actions: value.actions as SourceGrantAction[], routePolicy: value.routePolicy as RoutePolicy,
    shareWithAgent: value.shareWithAgent as ShareWithAgent, autoApprovePlans: value.autoApprovePlans, validUntil: value.validUntil,
    envelope: { maxFiles: value.maxFiles, maxTotalBytes: value.maxTotalBytes, maxCredits: value.maxCredits, maxCreditsPerPlan: value.maxCreditsPerPlan },
    used: { files: value.usedFiles, totalBytes: value.usedTotalBytes, credits: value.usedCredits },
    createdAt: value.createdAt, revokedAt, lastUsedAt, live: value.live,
  };
}

export async function listSourceGrants(workspaceKey: string, userId: string): Promise<{ ok: true; grants: SourceGrantView[]; truncated: boolean } | Failure> {
  if (!WORKSPACE_KEY.test(String(workspaceKey)) || !isId(userId)) return fail("INPUT_INVALID");
  const answer = await rpc("list_foundation_source_grants", { p_workspace_key: workspaceKey, p_user_id: userId, p_limit: SOURCE_GRANT_LIST_LIMIT + 1 });
  if (answer === null || !answer.ok || !Array.isArray(answer.body)) return fail("UNAVAILABLE");
  const grants: SourceGrantView[] = [];
  for (const row of answer.body) {
    const parsed = parseGrantView(row);
    if (parsed === null) return fail("UNAVAILABLE");
    grants.push(parsed);
  }
  return { ok: true, grants: grants.slice(0, SOURCE_GRANT_LIST_LIMIT), truncated: grants.length > SOURCE_GRANT_LIST_LIMIT };
}

/** Ends the grant and its credential in one transaction. Another person's, another workspace's, an absent or an already-revoked id is the same NOT_FOUND. */
export async function revokeSourceGrant(workspaceKey: string, userId: string, grantId: string): Promise<{ ok: true; revokedAt: string; credentialsRevoked: number } | Failure> {
  if (!WORKSPACE_KEY.test(String(workspaceKey)) || !isId(userId) || !isId(grantId)) return fail("NOT_FOUND");
  const answer = await rpc("revoke_foundation_source_grant", { p_workspace_key: workspaceKey, p_grant_id: grantId, p_actor_user_id: userId });
  if (answer === null) return fail("UNAVAILABLE");
  if (!answer.ok) return fail(answer.message.includes("source_grant_not_found") ? "NOT_FOUND" : "UNAVAILABLE");
  const body = answer.body;
  if (!isRecord(body) || !isTime(body.revokedAt) || !isCount(body.credentialsRevoked)) return fail("UNAVAILABLE");
  return { ok: true, revokedAt: body.revokedAt, credentialsRevoked: body.credentialsRevoked };
}

/** The kill switch: every grant and credential in every workspace, and every pending code. Works with every flag off. */
export async function revokeAllSourceGrants(): Promise<{ ok: true; grants: number; credentials: number; logins: number } | Failure> {
  const answer = await rpc("revoke_all_foundation_source_grants", {});
  if (answer === null || !answer.ok) return fail("UNAVAILABLE");
  const body = answer.body;
  if (!isRecord(body) || !isCount(body.grants) || !isCount(body.credentials) || !isCount(body.logins)) return fail("UNAVAILABLE");
  return { ok: true, grants: body.grants, credentials: body.credentials, logins: body.logins };
}

// ---- liveness, for lib/bridge-auth.ts --------------------------------------------------------------------------------------

export type BridgeAuthRow = {
  credentialId: string;
  grantId: string;
  workspaceKey: string;
  userId: string;
  authorizationRevision: number;
  deviceLabel: string;
  actions: readonly SourceGrantAction[];
  routePolicy: RoutePolicy;
  shareWithAgent: ShareWithAgent;
  autoApprovePlans: boolean;
  validUntil: string;
  envelope: { maxFiles: number; maxTotalBytes: number; maxCredits: number; maxCreditsPerPlan: number };
  used: { files: number; totalBytes: number; credits: number };
};

/** The credential's state, read now. `invalid`: no such credential. A refusal reason is the person's or time's doing, never a guess. */
export async function readBridgeCredential(token: string):
  Promise<{ ok: true; row: BridgeAuthRow } | { ok: true; row: null; reason: "invalid" | "revoked" | "expired" | "authorization_changed" } | Failure> {
  const hash = bridgeTokenSha256(token);
  if (hash === null) return { ok: true, row: null, reason: "invalid" };
  const answer = await rpc("authenticate_foundation_bridge_credential", { p_token_sha256: hash });
  if (answer === null || !answer.ok) return fail("UNAVAILABLE");
  const body = answer.body;
  if (body === null) return { ok: true, row: null, reason: "invalid" };
  if (!isRecord(body)) return fail("UNAVAILABLE");
  if (body.ok === false) {
    return body.reason === "revoked" || body.reason === "expired" || body.reason === "authorization_changed"
      ? { ok: true, row: null, reason: body.reason } : fail("UNAVAILABLE");
  }
  const view = parseGrantView({
    grantId: body.grantId, deviceLabel: body.deviceLabel, actions: body.actions, routePolicy: body.routePolicy, shareWithAgent: body.shareWithAgent,
    autoApprovePlans: body.autoApprovePlans, validUntil: body.validUntil, createdAt: body.validUntil, revokedAt: null, lastUsedAt: null, live: true,
    maxFiles: body.maxFiles, maxTotalBytes: body.maxTotalBytes, maxCredits: body.maxCredits, maxCreditsPerPlan: body.maxCreditsPerPlan,
    usedFiles: body.usedFiles, usedTotalBytes: body.usedTotalBytes, usedCredits: body.usedCredits,
  });
  if (body.ok !== true || view === null || !isId(body.credentialId) || !WORKSPACE_KEY.test(String(body.workspaceKey)) || !isId(body.userId)
    || !Number.isSafeInteger(body.authorizationRevision) || (body.authorizationRevision as number) < 1) return fail("UNAVAILABLE");
  return {
    ok: true,
    row: {
      credentialId: body.credentialId, grantId: view.grantId, workspaceKey: body.workspaceKey as string, userId: body.userId,
      authorizationRevision: body.authorizationRevision as number, deviceLabel: view.deviceLabel, actions: view.actions, routePolicy: view.routePolicy,
      shareWithAgent: view.shareWithAgent, autoApprovePlans: view.autoApprovePlans, validUntil: view.validUntil, envelope: view.envelope, used: view.used,
    },
  };
}
