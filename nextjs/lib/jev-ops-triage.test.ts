import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyOps, OPS_BUCKETS, OPS_CODES, OPS_TRIAGE_EVENT, opsTriageMode, recordOpsTriageShadow, scrubOpsInput,
  UNLISTED_CODE, type OpsJudge,
} from "./jev-ops-triage";
import { alertOcrFailure } from "./operations-alert-triggers";

const SHADOW = { TAVONEL_JEV_OPS_TRIAGE_MODE: "shadow" };
const PII = ["jane.doe@example.com", "JANE_DOE", "Q3 salary: $120,000", "quarantine/ws-acme/doc-1/source", "sk-live-abc123"];

let lines: string[];
beforeEach(() => {
  lines = [];
  for (const level of ["info", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(String(args[0])); });
  }
});
afterEach(() => vi.restoreAllMocks());

const judge = (over: Partial<OpsJudge> = {}): OpsJudge => ({
  pin: {
    modelId: "sionic-ai/jev-omni", promptSha256: "a".repeat(64), schemaSha256: "b".repeat(64),
    price: { date: "2026-12-25", revision: "r1", promptUsdPerToken: 0.000001, completionUsdPerToken: 0.000002 },
  },
  capReservationId: "cap-1",
  judge: vi.fn(async () => ({ ok: true as const, probabilities: { parse_reject: 0.9, unknown: 0.1 }, inputTokens: 100, outputTokens: 10 })),
  ...over,
});
const only = () => JSON.parse(lines.at(-1)!) as Record<string, unknown>;
const ambiguous = { source: "ocr", code: "OCR_RESPONSE_INVALID" };

describe("mode (G7)", () => {
  it("is off by default and for anything but shadow", () => {
    expect(opsTriageMode({})).toBe("off");
    expect(lines).toEqual([]);
    for (const raw of ["on", "true", "active", "SHADOW"]) expect(opsTriageMode({ TAVONEL_JEV_OPS_TRIAGE_MODE: raw })).toBe("off");
    expect(lines.every((line) => line.includes("TAVONEL_JEV_OPS_TRIAGE_MODE_INVALID"))).toBe(true);
  });

  it("off reads nothing, calls nothing and logs nothing", async () => {
    const j = judge();
    const input = { get source(): string { throw new Error("read"); } };
    await recordOpsTriageShadow(input, { judge: j, env: {} });
    expect(j.judge).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });
});

describe("settlement wiring", () => {
  it("passes the reason code and nothing that identifies the workspace or document", async () => {
    vi.stubEnv("TAVONEL_JEV_OPS_TRIAGE_MODE", "shadow");
    const failure = { workspaceKey: "ws-acme", documentId: "doc-42", reasonCode: "OCR_SOURCE_EMPTY" };
    await alertOcrFailure({ ...failure, outcome: "released" });
    await alertOcrFailure({ ...failure, reasonCode: "OCR_COMPLETED", outcome: "settled" });
    vi.unstubAllEnvs();
    expect(lines).toHaveLength(1);
    expect(only()).toMatchObject({ source: "ocr", code: "OCR_SOURCE_EMPTY", bucket: "parse_reject" });
    expect(lines[0]).not.toMatch(/ws-acme|doc-42/);
  });
});

describe("payload allowlist: zero PII", () => {
  it("refuses any extra key and never echoes it", async () => {
    const j = judge();
    for (const extra of ["message", "email", "documentText", "workspaceKey", "documentId", "jane.doe@example.com"]) {
      const input = { ...ambiguous, [extra]: PII[0] };
      expect(scrubOpsInput(input)).toBeNull();
      await recordOpsTriageShadow(input, { judge: j, env: SHADOW });
    }
    expect(j.judge).not.toHaveBeenCalled();
    for (const line of lines) expect(line).not.toMatch(/jane|documentText|workspaceKey|documentId|email/i);
  });

  it("refuses non-plain objects and a source outside the enum", () => {
    for (const input of [null, "AUTH_REQUIRED", [], new Error(PII[0]), new Map(), { source: PII[0] }, { code: "AUTH_REQUIRED" }]) {
      expect(scrubOpsInput(input)).toBeNull();
    }
  });

  it("drops free-form values in allowed keys before the judge and the log", async () => {
    const j = judge();
    for (const value of PII) {
      expect(scrubOpsInput({ source: "ocr", code: value, httpStatus: value })).toEqual({ source: "ocr", code: UNLISTED_CODE, httpStatus: null });
      await recordOpsTriageShadow({ source: "ocr", code: value, httpStatus: 500 }, { judge: j, env: SHADOW });
      for (const line of lines) expect(line).not.toContain(value);
    }
    for (const [sent] of vi.mocked(j.judge).mock.calls) {
      expect(sent.payload).toEqual({ source: "ocr", code: UNLISTED_CODE, httpStatus: 500 });
      expect(Object.keys(sent)).toEqual(["payload", "buckets"]);
    }
    expect(j.judge).toHaveBeenCalledTimes(PII.length);
  });

  it("bounds the status to an integer HTTP status", () => {
    for (const bad of [99, 600, 200.5, Number.NaN, "401", null]) {
      expect(scrubOpsInput({ source: "api", code: "NOPE", httpStatus: bad })!.httpStatus).toBeNull();
    }
  });
});

describe("buckets", () => {
  const bucket = (source: string, code?: string, httpStatus?: number) => classifyOps(scrubOpsInput({ source, code, httpStatus })!);

  it.each([
    ["api", "AUTH_REQUIRED", undefined, "auth"],
    ["api", "API_RATE_LIMITED", 429, "quota"],
    ["ocr", "OCR_TIMEOUT_OR_NETWORK", undefined, "ocr_timeout"],
    ["cdr", "ENCRYPTED_SOURCE", 422, "parse_reject"],
    ["ocr", "OCR_HTTP_UNAVAILABLE", 503, "transient_provider"],
    ["ocr", "OCR_HTTP_REJECTED", undefined, "unknown"],
    ["ocr", "OCR_HTTP_REJECTED", 401, "auth"],
    ["ocr", "OCR_HTTP_REJECTED", 415, "parse_reject"],
    ["ocr", undefined, 504, "ocr_timeout"],
    ["provider", undefined, 429, "quota"],
    ["provider", undefined, 503, "transient_provider"],
    ["api", "NOT_FOUND", 422, "unknown"],
    ["api", undefined, 503, "unknown"],
    ["ocr", "OCR_RESULT_WRITE_FAILED", undefined, "unknown"],
    ["api", undefined, undefined, "unknown"],
  ])("%s %s %s -> %s", (source, code, status, expected) => {
    expect(bucket(source, code as string | undefined, status as number | undefined)).toBe(expected);
  });

  const root = path.resolve(import.meta.dirname, "..");
  const sources = (dir: string): string => readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? "" : sources(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|^jev-ops-triage/.test(entry.name) ? readFileSync(full, "utf8") : "";
  }).join("\n");
  const worker = path.resolve(root, "..", "quarantine-sidecar", "foundation-cdr-worker", "src");

  it("lists only codes this repository really emits", () => {
    const all = [path.join(root, "lib"), path.join(root, "app"), worker].map(sources).join("\n");
    expect(OPS_CODES.filter((code) => !new RegExp(`\\b${code}\\b`).test(all))).toEqual([]);
    expect(new Set(OPS_CODES).size).toBe(OPS_CODES.length);
    expect(OPS_BUCKETS).toEqual(["auth", "quota", "ocr_timeout", "parse_reject", "transient_provider", "unknown"]);
  });

  it("covers every OCR failure code the CDR worker records", () => {
    const table = readFileSync(path.join(worker, "ocr.ts"), "utf8").split("export const OCR_FAILURE_CATEGORY")[1]!.split("};")[0]!;
    const codes = [...table.matchAll(/^\s*(OCR_[A-Z_]+):/gm)].map((m) => m[1]!).filter((c) => c !== "OCR_REVIEW_ALREADY_EXISTS");
    expect(codes.length).toBeGreaterThan(8);
    expect(codes.filter((code) => !OPS_CODES.includes(code))).toEqual([]);
  });
});

describe("shadow record and judge", () => {
  const run = async (input: unknown, j?: OpsJudge) => {
    await recordOpsTriageShadow(input, { judge: j, env: SHADOW });
    return only();
  };

  it("logs the deterministic bucket with no judge wired", async () => {
    expect(await run(ambiguous)).toEqual({
      event: OPS_TRIAGE_EVENT, source: "ocr", code: "OCR_RESPONSE_INVALID", httpStatus: null, bucket: "unknown",
      modelStage: "NOT_CONFIGURED", recommendedBucket: "unknown", calls: 0, inputTokens: 0, outputTokens: 0,
      spendMicroUsd: 0, capReservationId: null,
    });
  });

  it("does not consult a judge for a decided bucket or an empty payload", async () => {
    const j = judge();
    expect((await run({ source: "api", code: "AUTH_REQUIRED" }, j)).modelStage).toBe("NOT_NEEDED");
    expect((await run({ source: "api" }, j)).modelStage).toBe("NOT_NEEDED");
    expect(j.judge).not.toHaveBeenCalled();
  });

  it("refuses without a cap reservation (G0) or a full pin (G1)", async () => {
    const good = judge();
    for (const bad of [
      { capReservationId: " " },
      { pin: { ...good.pin, modelId: "" } },
      { pin: { ...good.pin, promptSha256: "x" } },
      { pin: { ...good.pin, price: { ...good.pin.price, promptUsdPerToken: 0 } } },
    ]) {
      const j = judge(bad);
      expect((await run(ambiguous, j)).modelStage).toBe("NOT_ADMITTED");
      expect(j.judge).not.toHaveBeenCalled();
    }
  });

  it("abstains while thresholds are uncalibrated (G2), still recording spend (G8)", async () => {
    expect(await run(ambiguous, judge())).toMatchObject({
      modelStage: "ANSWERED", bucket: "unknown", recommendedBucket: "unknown",
      calls: 1, inputTokens: 100, outputTokens: 10, spendMicroUsd: 120, capReservationId: "cap-1",
    });
  });

  it("keeps the model bucket advisory and rejects a malformed answer (G5)", async () => {
    const thresholds = { top1Min: 0.8, marginMin: 0.5 };
    expect(await run(ambiguous, judge({ thresholds }))).toMatchObject({ bucket: "unknown", recommendedBucket: "parse_reject" });
    for (const probabilities of [{ [PII[0]!]: 1 }, { parse_reject: 0.9 }, { parse_reject: "0.9", unknown: 0.1 }, {}]) {
      const j = judge({ thresholds, judge: async () => ({ ok: true, probabilities, inputTokens: 1, outputTokens: 1 }) });
      expect((await run(ambiguous, j)).recommendedBucket).toBe("unknown");
    }
    for (const line of lines) expect(line).not.toContain(PII[0]);
  });

  it("fails closed when the judge refuses, throws or hangs, without logging the error", async () => {
    const cases: [string, Partial<OpsJudge>][] = [
      ["REFUSED", { judge: async () => ({ ok: false }) }],
      ["FAILED", { judge: async () => { throw new Error(PII[0]); } }],
      ["FAILED", { timeoutMs: 1, judge: () => new Promise(() => {}) }],
    ];
    for (const [modelStage, over] of cases) {
      expect(await run(ambiguous, judge(over))).toMatchObject({ modelStage, bucket: "unknown", recommendedBucket: "unknown", calls: 1, spendMicroUsd: -1 });
    }
    for (const line of lines) expect(line).not.toContain(PII[0]);
  });
});
