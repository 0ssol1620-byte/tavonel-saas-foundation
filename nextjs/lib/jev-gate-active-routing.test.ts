import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  completeGateDispatch, jevRoutingStatus, parseGateReceipts, prepareGateDispatch, verifyGateContext,
  type AdmissionFacts, type JevGateConfig, type JevGateStore, type JevRoutingUsage, type WorkerGateReceipt,
} from "./jev-gate-control-plane";
import { handleJevGateDispatch, JEV_GATE_SIGNATURE_HEADER, JEV_GATE_TIMESTAMP_HEADER } from "./jev-gate-dispatch-handler";
import { agentToolFor, agentToolsFor } from "./agent-mcp-registry";
import { jevRoutingStatusResult, JEV_STATUS_TOOL_FLAG } from "./agent-mcp-tools-jev";
import { AGENT_MCP_TOOLS } from "./agent-mcp-tools";

const WS = "pilot-jevtest1";
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-25T14:00:00.000Z");
const BINDING = { timestamp: NOW.toISOString(), requestId: "req-jev-active-0001", inputSha256: `sha256:${"a".repeat(64)}` };
const ACTIVE: JevGateConfig = {
  mode: "active", dailyCapMicro: 250_000, maxPagesPerDocument: 4, allowlisted: true, capMicroOverride: null,
};
const FACTS: AdmissionFacts = { consentGranted: true, externalTransferAllowed: true, sensitivity: "public" };

function fakeStore(config: JevGateConfig, over: Partial<JevGateStore> = {}, usage: JevRoutingUsage | null = null) {
  const reserves: Parameters<JevGateStore["reserve"]>[0][] = [];
  const rows: unknown[] = [];
  const store: JevGateStore = {
    async readConfig() { return config; },
    async readAdmissionFacts() { return FACTS; },
    async reserve(input) {
      reserves.push(input);
      return { ok: true, code: "RESERVED", reservationId: "res-1", reservedMicro: input.amountMicro };
    },
    async settle() { return { ok: true, code: "SETTLED" }; },
    async release() { return { ok: true, code: "RELEASED" }; },
    async recordReceipts(batch) { rows.push(...batch); return batch.length; },
    async readRoutingUsage() { return usage; },
    ...over,
  };
  return { store, reserves, rows };
}

const prepare = (store: JevGateStore, applyRouting?: boolean) => prepareGateDispatch({
  store, secret: SECRET, workspaceKey: WS, facts: FACTS, operationKey: "jev-op", pageCount: 2,
  textBytesPerBatch: 0, binding: BINDING, now: NOW, ...(applyRouting === undefined ? {} : { applyRouting }),
});

const escalated: WorkerGateReceipt = {
  schemaVersion: "tavonel.jev_gate_receipt.v1", pageIndex0: 0, pageNumber1: 1, mode: "active", profile: "CORE-8",
  authority: "R2_ACTIVE_ESCALATE_ONLY", calibration: "UNCALIBRATED", state: "SCORED", verdict: "V_TABLE_DENSE",
  marginState: "SURE", top1: 0.9, margin: 0.8, probabilities: { V_TABLE_DENSE: 0.9, V_CLEAN: 0.1 }, answers: {},
  championRoute: "native", recommendedRoute: "ocr", executedRoute: "raster", divergence: true,
  reasonCodes: ["GATE_SCORED", "ACTIVE_OCR_APPLIED"], modelId: "mistral-small-2603",
  servedModelId: "mistral-small-2603", promptSha256: "a".repeat(64), legacyCalibratedPromptSha256: "b".repeat(64),
  configSha256: "c".repeat(64), renderSpec: "page_png_144dpi_v1", imageSha256: "d".repeat(64),
  capReservationId: "res-1", batchIndex: 0, batchInputTokens: 500, batchSpendMicroUsd: 80, batchLatencyMs: 100,
  providerRequestId: "prov-1",
};

describe("active mode dispatch", () => {
  it("signs active only for a caller that applies the reader's answer", async () => {
    for (const [applyRouting, expected] of [[true, "active"], [false, "shadow"], [undefined, "shadow"]] as const) {
      const { store, reserves } = fakeStore(ACTIVE);
      const plan = await prepare(store, applyRouting);
      expect(plan.kind).toBe("gate");
      if (plan.kind !== "gate") continue;
      expect(verifyGateContext(SECRET, BINDING, plan.headers, NOW)?.mode).toBe(expected);
      expect(reserves[0].metadata.mode).toBe(expected);
      expect(reserves[0].capMicro).toBe(250_000);
    }
  });

  it("never upgrades a shadow or off config", async () => {
    const shadow = await prepare(fakeStore({ ...ACTIVE, mode: "shadow" }).store, true);
    expect(shadow.kind === "gate" && shadow.context.mode).toBe("shadow");
    const off = fakeStore({ ...ACTIVE, mode: "off" });
    expect((await prepare(off.store, true)).kind).toBe("champion");
    expect(off.reserves).toHaveLength(0);
  });

  it.each([
    ["zero cap", { dailyCapMicro: 0 }, "CAP_ZERO"],
    ["not allowlisted", { allowlisted: false }, "WORKSPACE_NOT_ALLOWLISTED"],
  ])("stays champion and reserves nothing: %s", async (_label, over, code) => {
    const { store, reserves } = fakeStore({ ...ACTIVE, ...over });
    const plan = await prepare(store, true);
    expect(plan.kind === "champion" && plan.reasonCodes).toContain(code);
    expect(reserves).toHaveLength(0);
  });

  it.each(["CAP_EXCEEDED", "STORE_UNAVAILABLE"])("stays champion when the reserve answers %s", async (code) => {
    const { store } = fakeStore(ACTIVE, { async reserve() { return { ok: false, code }; } });
    expect(await prepare(store, true)).toEqual({ kind: "champion", reasonCodes: [code] });
  });
});

describe("active receipts and audit", () => {
  it("accepts an escalation only in active mode, only native to raster on a scored ocr recommendation", () => {
    expect(parseGateReceipts([escalated])).not.toBeNull();
    for (const over of [
      { mode: "shadow" }, { mode: "canary" }, { recommendedRoute: "native" }, { recommendedRoute: "hold" },
      { championRoute: "raster", executedRoute: "native" }, { championRoute: "none", executedRoute: "raster" },
      { executedRoute: "none" },
    ]) {
      expect(parseGateReceipts([{ ...escalated, ...over }]), JSON.stringify(over)).toBeNull();
    }
  });

  it("persists what was executed and settles the reported spend", async () => {
    const { store, rows } = fakeStore(ACTIVE);
    const done = await completeGateDispatch({
      store, workspaceKey: WS, documentId: "doc-1", operationKey: "jev-op", capReservationId: "res-1",
      reservedMicro: 10_000, gateReceipts: [escalated], responseSha256: null,
    });
    expect(done).toMatchObject({ settled: true, settledMicro: 80, receiptsRecorded: 1, receiptsRefused: false });
    expect(rows[0]).toMatchObject({
      mode: "active", recommended_action: "ocr", champion_route: "native", executed_action: "raster",
      reason_code: "GATE_SCORED,ACTIVE_OCR_APPLIED",
    });
  });
});

describe("routing status", () => {
  const usage = { committedMicro: 200_000, activePages: 10, escalatedPages: 3, truncated: false };

  it("reports mode, cap use and escalations", async () => {
    const status = await jevRoutingStatus({ store: fakeStore(ACTIVE, {}, usage).store, workspaceKey: WS, now: NOW });
    expect(status).toMatchObject({
      mode: "active", activeRouting: true, reasonCodes: [], dailyCapMicro: 250_000, remainingMicro: 50_000,
      today: usage, windowStart: "2026-12-25T00:00:00.000Z", calibration: "UNCALIBRATED",
    });
  });

  it("says why it is not active, and unknown usage is null", async () => {
    const status = await jevRoutingStatus({
      store: fakeStore({ ...ACTIVE, allowlisted: false }).store, workspaceKey: WS, now: NOW,
    });
    expect(status).toMatchObject({ activeRouting: false, dailyCapMicro: 0, remainingMicro: null, today: null });
    expect(status.reasonCodes).toContain("WORKSPACE_NOT_ALLOWLISTED");
  });

  it("is served by the signed dispatch endpoint without reserving", async () => {
    const { store, reserves } = fakeStore(ACTIVE, {}, usage);
    const send = (signingSecret: string) => {
      const body = JSON.stringify({ action: "status", workspaceKey: WS });
      const timestamp = NOW.toISOString();
      const digest = createHash("sha256").update(body, "utf8").digest("hex");
      return handleJevGateDispatch(new Request("https://foundation.example/x", {
        method: "POST", body,
        headers: {
          [JEV_GATE_TIMESTAMP_HEADER]: timestamp,
          [JEV_GATE_SIGNATURE_HEADER]: createHmac("sha256", signingSecret)
            .update(`jev-gate.${timestamp}.${digest}`, "utf8").digest("base64url"),
        },
      }), { env: { FOUNDATION_JEV_GATE_HMAC: SECRET }, store, now: () => NOW });
    };
    const ok = await send(SECRET);
    expect(await ok.json()).toMatchObject({ ok: true, status: { mode: "active", activeRouting: true } });
    expect((await send("x".repeat(40))).status).toBe(401);
    expect(reserves).toHaveLength(0);
  });

  it("is an MCP tool only behind its flag", async () => {
    expect(agentToolsFor(WS, {})).toBe(AGENT_MCP_TOOLS);
    expect(agentToolFor("get_jev_routing_status", WS, {})).toBeNull();
    const tool = agentToolFor("get_jev_routing_status", WS, { [JEV_STATUS_TOOL_FLAG]: "true" });
    expect(tool).toMatchObject({ mode: "read", scope: "agent:read" });
    const result = await jevRoutingStatusResult(fakeStore(ACTIVE, {}, usage).store, WS, NOW);
    expect(result).toMatchObject({ ok: true, output: { mode: "active" } });
  });
});

describe("active mode migration", () => {
  const read = (path: string) => readFileSync(resolve(import.meta.dirname, "../../supabase", path), "utf8");

  it("widens the mode checks, keeps the default off, and rolls back", async () => {
    const db = new PGlite();
    await db.exec("create role anon; create role authenticated; create role service_role;");
    await db.exec(read("migrations/20261213140000_jev_gate_control_plane.sql"));
    const setMode = (mode: string) => db.query(`update public.foundation_jev_gate_config set mode = '${mode}'`);
    await expect(setMode("active")).rejects.toThrow(/mode_check/);
    await db.exec(read("migrations/20261225000000_jev_gate_active_mode.sql"));
    const before = await db.query<{ mode: string }>("select mode from public.foundation_jev_gate_config");
    expect(before.rows[0].mode).toBe("off");
    await setMode("active");
    await expect(setMode("autopilot")).rejects.toThrow(/mode_check/);
    await db.exec(read("drafts/rollback-20261225000000-jev-gate-active-mode.sql"));
    const after = await db.query<{ mode: string }>("select mode from public.foundation_jev_gate_config");
    expect(after.rows[0].mode).toBe("off");
    await expect(setMode("active")).rejects.toThrow(/mode_check/);
  }, 120_000);
});
