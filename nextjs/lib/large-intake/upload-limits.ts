/*
  WO-LI-1 (d): the upload rate and daily caps as a PURE function of the plan allowance. Not wired.

  Nothing calls this. The limits that bind today are literals in the admission function's SQL
  (supabase/migrations/0051_intake_ceiling_and_gate_evidence.sql: 20 uploads and 500 MiB a minute,
  200 uploads and 2 GiB a day; a free evaluation 5 / 100 MiB and 10 / 150 MiB), and
  `upload-limits.test.ts` reads that file and fails if the constants below stop describing it. Wiring
  this in means a production migration to the admission function (WO-LI-7) and is not done here.

  Why the daily byte cap moves and the rest does not (DESIGN finding F-5: a 5 GB folder takes at least
  three days under 2 GiB a day even if every file were admitted):

  - The per-minute limits, the daily upload COUNT and the trial limits are unchanged. They are what
    stops a scripted flood and a free-evaluation farm, and nothing about a big plan makes either safer
    to loosen.
  - The daily BYTES follow what the plan can actually store: the storage the workspace has left,
    never below today's 2 GiB (no plan gets less than it has), never above a hard cap (start value
    20 GiB, the DESIGN 3.3 figure). Storage left already bounds how many bytes could still be kept, so
    the cap adds nothing a customer is allowed to hold anyway; it bounds the work done on the way in.
  - Parts a splitter creates are not uploads the customer made. They do not count against the 200 a
    day; they are bounded by a parts-in-flight cap and by the run's own envelope in credits.

  Input it cannot trust (a missing or non-finite storage figure, a negative number) falls to today's
  limits, the stricter reading: an unreadable allowance never widens anything.
*/

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export type RateLimits = {
  perMinute: { uploads: number; bytes: number };
  perDay: { uploads: number; bytes: number };
};

/** The admission function's literals for a paying or legacy workspace. Pinned to the SQL by upload-limits.test.ts. */
export const CURRENT_LIMITS: RateLimits = {
  perMinute: { uploads: 20, bytes: 500 * MIB },
  perDay: { uploads: 200, bytes: 2 * GIB },
};
/** The admission function's literals for a free evaluation. */
export const CURRENT_TRIAL_LIMITS: RateLimits = {
  perMinute: { uploads: 5, bytes: 100 * MIB },
  perDay: { uploads: 10, bytes: 150 * MIB },
};

/** Start values, uncalibrated: nothing has measured what ingest at this rate costs. */
export const DAILY_BYTES_HARD_CAP = 20 * GIB;
export const PARTS_IN_FLIGHT_CAP = 24;
export const ACTIVE_RUNS_CAP = 2;
export const STAGING_TTL_HOURS = 24;

export type UploadLimitInput = {
  kind: "trial" | "paid" | "unknown";
  /** The plan's storage allowance in bytes; null where the workspace has none recorded. */
  storageLimitBytes: number | null;
  storageUsedBytes: number;
};

export type UploadLimits = RateLimits & {
  /** Admissions a splitter creates are not counted against `perDay.uploads`. */
  systemParts: { countedAgainstUploads: false; inFlightCap: number };
  activeRuns: number;
  stagingTtlHours: number;
  /** Which rule produced the daily bytes, so a refusal message can say what the number is. */
  dailyBytesBasis: "current" | "trial" | "storage_remaining" | "hard_cap";
};

const ok = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function uploadLimitsFor(input: UploadLimitInput): UploadLimits {
  const shared = {
    systemParts: { countedAgainstUploads: false as const, inFlightCap: PARTS_IN_FLIGHT_CAP },
    activeRuns: ACTIVE_RUNS_CAP,
    stagingTtlHours: STAGING_TTL_HOURS,
  };
  if (input.kind === "trial") return { ...structuredClone(CURRENT_TRIAL_LIMITS), ...shared, dailyBytesBasis: "trial" };
  const current = (): UploadLimits => ({ ...structuredClone(CURRENT_LIMITS), ...shared, dailyBytesBasis: "current" });
  if (input.kind !== "paid" || !ok(input.storageLimitBytes) || !ok(input.storageUsedBytes)) return current();

  const remaining = Math.max(0, Math.floor(input.storageLimitBytes) - Math.floor(input.storageUsedBytes));
  const bytes = Math.min(DAILY_BYTES_HARD_CAP, Math.max(CURRENT_LIMITS.perDay.bytes, remaining));
  const limits = current();
  limits.perDay.bytes = bytes;
  limits.dailyBytesBasis = bytes === DAILY_BYTES_HARD_CAP ? "hard_cap" : bytes === CURRENT_LIMITS.perDay.bytes ? "current" : "storage_remaining";
  return limits;
}
