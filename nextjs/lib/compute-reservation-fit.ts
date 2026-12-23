/*
  The hold for an upload nobody has counted yet, fitted to what the account can still pay.

  A PDF or Office file is held at the processing ceiling (`reservationPageCeiling`), because nothing
  on this server has counted it. A free evaluation is smaller than that ceiling, so holding the
  ceiling refused every such upload; so did any paid balance under it.

  The hold is never sized by the client's page count: under the page meter a settlement is capped at
  the hold (20261117120000), so a claim of one page would read a whole document for one page. It is
  lowered only to *everything the account has left*, and only while no other hold is in flight --
  money parked in another hold comes back, and a small hold taken beside it would be the same
  one-page read, repeatable. The reservation RPC still decides: a figure read here that is stale by
  the time it runs is refused by it, and a failed read keeps the original refusal.

  What this does not do: stop a read at the hold. An account with less than the ceiling left can
  still have one longer document read for what it has left. Stopping that needs the worker to know
  the page allowance before OCR.
*/
import { reserveFoundationCompute } from "./compute-reservation";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { STANDARD_UNITS_PER_PAGE } from "./usage-pricing";

type Upload = { workspaceKey: string; documentId: string; userId: string };
type Row = Record<string, unknown>;

async function rows(path: string): Promise<Row[] | null> {
  const config = readSupabaseAdminConfig();
  if (!config) return null;
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/${path}`);
    const body: unknown = response.ok ? await response.json() : null;
    return Array.isArray(body) ? body as Row[] : null;
  } catch {
    return null;
  }
}

const isUnits = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isLive = (row: Row, now: number) => row.state === "reserved" && !(Date.parse(String(row.expires_at)) <= now);

/** `reserve_foundation_compute_v3`'s own trial sum. Null while a hold is in flight, or unreadable. */
async function trialUnitsLeft(userId: string): Promise<number | null> {
  const [policy, holds] = await Promise.all([
    rows("foundation_trial_policy?select=page_limit&policy_key=eq.default&limit=1"),
    rows(`foundation_compute_reservations?${new URLSearchParams({
      select: "state,expires_at,settled_credits", user_id: `eq.${userId}`, billing_source: "eq.trial",
    })}`),
  ]);
  const pageLimit = policy?.[0]?.page_limit;
  if (!isUnits(pageLimit) || !holds) return null;
  const now = Date.now();
  if (holds.some((row) => isLive(row, now))) return null;
  let used = 0;
  for (const row of holds) {
    if (row.state !== "settled" && row.state !== "operator_review") continue;
    if (!isUnits(row.settled_credits)) return null;
    used += row.settled_credits;
  }
  return pageLimit * STANDARD_UNITS_PER_PAGE - used;
}

/**
 * The paid balance, counting the lapsed holds the RPC's sweep returns before it compares.
 * Null while a hold is in flight, or unreadable.
 */
async function paidUnitsLeft(workspaceKey: string): Promise<number | null> {
  // Every open hold, plus every row young enough to have been opened and closed during this read.
  const holdsPath = `foundation_compute_reservations?${new URLSearchParams({
    select: "reservation_id,state,expires_at,reserved_credits", workspace_key: `eq.${workspaceKey}`,
    billing_source: "eq.paid", or: `(state.eq.reserved,created_at.gt.${new Date(Date.now() - 15 * 60_000).toISOString()})`,
    order: "reservation_id",
  })}`;
  const before = await rows(holdsPath);
  const account = await rows(`foundation_billing_accounts?${new URLSearchParams({
    select: "credit_balance", workspace_key: `eq.${workspaceKey}`, limit: "1",
  })}`);
  // Read again: a hold opened or released around the balance read makes that balance a partial one.
  const after = await rows(holdsPath);
  const balance = account?.[0]?.credit_balance;
  if (!before || !after || !isUnits(balance)) return null;
  const now = Date.now();
  if ([...before, ...after].some((row) => isLive(row, now))) return null;
  if (before.map((row) => row.reservation_id).join() !== after.map((row) => row.reservation_id).join()) return null;
  let lapsed = 0;
  for (const row of after) {
    if (row.state !== "reserved") continue;
    if (!isUnits(row.reserved_credits)) return null;
    lapsed += row.reserved_credits;
  }
  return balance + lapsed;
}

/** The pages of the hold this document already has, so a retried request replays it. */
async function heldPages(upload: Upload): Promise<number | null> {
  const held = await rows(`foundation_compute_reservations?${new URLSearchParams({
    select: "reserved_credits", document_id: `eq.${upload.documentId}`, workspace_key: `eq.${upload.workspaceKey}`,
    state: "eq.reserved", limit: "1",
  })}`);
  const units = held?.[0]?.reserved_credits;
  return isUnits(units) ? units / STANDARD_UNITS_PER_PAGE : null;
}

export async function reserveUploadCompute(upload: Upload & {
  /** The hold for a source of unknown length: the server's ceiling, or the client's count if larger. */
  ceilingPages: number;
  /** The client's count, or 1. A fitted hold is never below it, so it can refuse but never shrink. */
  claimedPages: number;
}) {
  const { workspaceKey, documentId, userId, ceilingPages, claimedPages } = upload;
  const reserve = (estimatedPages: number) =>
    reserveFoundationCompute({ workspaceKey, documentId, userId, estimatedPages });
  const full = await reserve(ceilingPages);
  if (full.ok) return full;

  if (full.code === "COMPUTE_IDEMPOTENCY_CONFLICT") {
    const pages = await heldPages(upload);
    return pages !== null && pages >= claimedPages && pages < ceilingPages ? reserve(pages) : full;
  }
  const left = full.code === "TRIAL_PAGE_LIMIT_EXCEEDED" ? await trialUnitsLeft(userId)
    : full.code === "GPU_CREDITS_REQUIRED" ? await paidUnitsLeft(workspaceKey)
      : null;
  if (left === null) return full;
  const pages = Math.floor(left / STANDARD_UNITS_PER_PAGE);
  return pages >= claimedPages && pages < ceilingPages ? reserve(pages) : full;
}
