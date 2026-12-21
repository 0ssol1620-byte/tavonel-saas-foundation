import { createHash, randomBytes } from "node:crypto";
import { sealClaims, unsealClaims } from "./sealed-claims";
import { ROOT_GRANT_PATTERN } from "./workflow-mcp";
import type { PolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-55: the ROOT GRANT of scan_sources. A person, in the trusted workspace screen, allows an agent to list the sources of one root; the
  receipt is a sealed handle (`wfrg_...`) the agent hands to scan_sources. The agent never names a path, a folder or a URL: the server's
  tool schema refuses those by name, and the only root kind this server issues is `library` (the sources the allowing person may read).

  The grant carries no authority of its own beyond "list": every source it surfaces is still checked against what the CALLING person may
  read (workflow-mcp-sources-tools.ts), and a source used in a plan is checked again by plan_knowledge_setup and by request_compile.

  What a use checks, in this order: it opens (sealed by this server, for this purpose), it is this workspace's and this person's, it has not
  expired, the workspace's policy epoch can be read, and it is the epoch the grant was issued at. A grant therefore dies with any change of
  the workspace's permissions, and in at most ROOT_GRANT_MAX_TTL_SECONDS on its own. There is no revocation list in this version: the short
  life and the epoch are the whole of it (a tombstone kind for it would need the job ledger's constraint widened).
*/

export const ROOT_GRANT_PREFIX = "wfrg_";
const PURPOSE = "workflow-root-grant";
export const ROOT_GRANT_DEFAULT_TTL_SECONDS = 3600;
export const ROOT_GRANT_MAX_TTL_SECONDS = 4 * 3600;
/** The root kinds this server issues. `connection` and `connector` roots are named in the design and not built. */
export const ROOT_KINDS = ["library"] as const;
export type RootKind = (typeof ROOT_KINDS)[number];

export type RootGrantClaims = {
  v: 1;
  /** workspace key */ w: string;
  /** the person who allowed it, and the only person who may use it */ u: string;
  /** root kind */ k: RootKind;
  /** the WORKSPACE policy epoch at issue */ pe: number;
  /** expiry, epoch seconds */ exp: number;
  /** nonce */ j: string;
};

export function sealRootGrant(input: { key: Buffer; now: number; workspaceKey: string; userId: string; kind: RootKind; epoch: number; ttlSeconds?: number }): { id: string; expiresAt: number } {
  const ttl = Math.min(Math.max(1, Math.trunc(input.ttlSeconds ?? ROOT_GRANT_DEFAULT_TTL_SECONDS)), ROOT_GRANT_MAX_TTL_SECONDS);
  const exp = Math.floor(input.now / 1000) + ttl;
  const claims: RootGrantClaims = { v: 1, w: input.workspaceKey, u: input.userId, k: input.kind, pe: input.epoch, exp, j: randomBytes(12).toString("base64url") };
  const id = `${ROOT_GRANT_PREFIX}${sealClaims(PURPOSE, claims, input.key)}`;
  if (!new RegExp(ROOT_GRANT_PATTERN).test(id)) throw new Error("ROOT_GRANT_SHAPE_INVALID");
  return { id, expiresAt: exp * 1000 };
}

export type RootGrantUse =
  | { ok: true; claims: RootGrantClaims; /** a hex digest naming the grant, for audit and for binding a scan cursor: never the grant itself */ ref: string }
  | { ok: false; code: "ROOT_GRANT_INVALID" | "POLICY_EPOCH_CHANGED" | "AUTHORITY_UNAVAILABLE" };

export const rootGrantRef = (grantId: string): string => createHash("sha256").update(`wf-root-grant\n${grantId}`).digest("hex").slice(0, 32);

/** Every refusal that is not about the epoch reads the same: nothing says whether a grant exists, belongs to someone else or expired. */
export async function openRootGrant(input: { grantId: string; key: Buffer; now: number; workspaceKey: string; userId: string; policyEpoch: PolicyEpochReader | undefined }): Promise<RootGrantUse> {
  const invalid = { ok: false, code: "ROOT_GRANT_INVALID" } as const;
  if (!input.grantId.startsWith(ROOT_GRANT_PREFIX)) return invalid;
  const c = unsealClaims(PURPOSE, input.grantId.slice(ROOT_GRANT_PREFIX.length), input.key);
  if (!c || c.v !== 1 || typeof c.w !== "string" || typeof c.u !== "string" || typeof c.k !== "string" || !(ROOT_KINDS as readonly string[]).includes(c.k)
    || typeof c.pe !== "number" || !Number.isSafeInteger(c.pe) || typeof c.exp !== "number" || typeof c.j !== "string") return invalid;
  if (c.w !== input.workspaceKey || c.u !== input.userId || c.exp * 1000 <= input.now) return invalid;
  let live: number | null = null;
  try { live = input.policyEpoch ? await input.policyEpoch(input.workspaceKey) : null; } catch { live = null; }
  if (live === null || !Number.isSafeInteger(live)) return { ok: false, code: "AUTHORITY_UNAVAILABLE" };
  if (live !== c.pe) return { ok: false, code: "POLICY_EPOCH_CHANGED" };
  return { ok: true, claims: c as unknown as RootGrantClaims, ref: rootGrantRef(input.grantId) };
}
