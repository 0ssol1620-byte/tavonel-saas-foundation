import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_RUNS_CAP, CURRENT_LIMITS, CURRENT_TRIAL_LIMITS, DAILY_BYTES_HARD_CAP, PARTS_IN_FLIGHT_CAP, uploadLimitsFor,
} from "./upload-limits";

const SQL = readFileSync(resolve(import.meta.dirname, "../../../supabase/migrations/0051_intake_ceiling_and_gate_evidence.sql"), "utf8");
const GIB = 1024 ** 3;

describe("the constants describe the SQL that binds today", () => {
  it("matches the admission function's literals for a paying workspace", () => {
    expect(SQL).toContain(`v_minute_count_limit integer := ${CURRENT_LIMITS.perMinute.uploads};`);
    expect(SQL).toContain(`v_minute_byte_limit bigint := ${CURRENT_LIMITS.perMinute.bytes};`);
    expect(SQL).toContain(`v_day_count_limit integer := ${CURRENT_LIMITS.perDay.uploads};`);
    expect(SQL).toContain(`v_day_byte_limit bigint := ${CURRENT_LIMITS.perDay.bytes};`);
  });

  it("gives a free evaluation no velocity limit of its own", () => {
    const open = readFileSync(resolve(import.meta.dirname, "../../../supabase/migrations/20261225010000_trial_mcp_open.sql"), "utf8");
    expect(open).not.toMatch(/v_(minute|day)_(count|byte)_limit :=/);
    expect(open).toContain(`v_day_count_limit integer := ${CURRENT_LIMITS.perDay.uploads};`);
    expect(CURRENT_TRIAL_LIMITS).toEqual(CURRENT_LIMITS);
  });
});

describe("uploadLimitsFor", () => {
  const paid = (storageLimitBytes: number | null, storageUsedBytes = 0) => uploadLimitsFor({ kind: "paid", storageLimitBytes, storageUsedBytes });

  it("leaves a free evaluation exactly where it is", () => {
    const limits = uploadLimitsFor({ kind: "trial", storageLimitBytes: 500 * GIB, storageUsedBytes: 0 });
    expect(limits).toMatchObject({ ...CURRENT_TRIAL_LIMITS, dailyBytesBasis: "trial" });
  });

  it("changes only the daily bytes for a paid workspace: the counts and the per-minute limits stay", () => {
    const limits = paid(10 * GIB, 1 * GIB);
    expect(limits.perMinute).toEqual(CURRENT_LIMITS.perMinute);
    expect(limits.perDay.uploads).toBe(CURRENT_LIMITS.perDay.uploads);
    expect(limits.perDay.bytes).toBe(9 * GIB);
    expect(limits.dailyBytesBasis).toBe("storage_remaining");
  });

  it("never gives a plan less than today's daily bytes", () => {
    expect(paid(10 * GIB, 10 * GIB).perDay.bytes).toBe(CURRENT_LIMITS.perDay.bytes);
    expect(paid(10 * GIB, 50 * GIB).perDay.bytes).toBe(CURRENT_LIMITS.perDay.bytes);
    expect(paid(1 * GIB).perDay.bytes).toBe(CURRENT_LIMITS.perDay.bytes);
    expect(paid(0).dailyBytesBasis).toBe("current");
  });

  it("never gives more than the hard cap, however large the plan", () => {
    expect(paid(500 * GIB).perDay.bytes).toBe(DAILY_BYTES_HARD_CAP);
    expect(paid(500 * GIB).dailyBytesBasis).toBe("hard_cap");
    expect(paid(Number.MAX_SAFE_INTEGER).perDay.bytes).toBe(DAILY_BYTES_HARD_CAP);
  });

  it("is monotone in the storage left", () => {
    let last = 0;
    for (let used = 100 * GIB; used >= 0; used -= 3 * GIB) {
      const bytes = paid(100 * GIB, used).perDay.bytes;
      expect(bytes).toBeGreaterThanOrEqual(last);
      last = bytes;
    }
  });

  it("falls to today's limits for any input it cannot trust, and never widens", () => {
    for (const bad of [
      uploadLimitsFor({ kind: "unknown", storageLimitBytes: 500 * GIB, storageUsedBytes: 0 }),
      paid(null), paid(Number.NaN), paid(-1), paid(10 * GIB, Number.NaN), paid(10 * GIB, -5), paid(Number.POSITIVE_INFINITY),
    ]) {
      expect(bad.perDay).toEqual(CURRENT_LIMITS.perDay);
      expect(bad.perMinute).toEqual(CURRENT_LIMITS.perMinute);
    }
  });

  it("does not count a splitter's parts as uploads, and bounds them by work in flight and by active runs", () => {
    const limits = paid(100 * GIB);
    expect(limits.systemParts).toEqual({ countedAgainstUploads: false, inFlightCap: PARTS_IN_FLIGHT_CAP });
    expect(limits.activeRuns).toBe(ACTIVE_RUNS_CAP);
  });

  it("does not hand out a shared object (a caller editing one result cannot change the next)", () => {
    const first = paid(100 * GIB);
    first.perDay.bytes = 1;
    first.perMinute.uploads = 1;
    expect(paid(100 * GIB).perDay.bytes).toBe(DAILY_BYTES_HARD_CAP);
    expect(CURRENT_LIMITS.perMinute.uploads).toBe(20);
  });

  it("states that a single day at the hard cap is about 41 minutes of the per-minute limit, so the minute limit is the real throttle", () => {
    const minutes = DAILY_BYTES_HARD_CAP / CURRENT_LIMITS.perMinute.bytes;
    expect(Math.ceil(minutes)).toBe(41);
  });
});
