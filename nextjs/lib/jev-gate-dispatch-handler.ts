import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  completeGateDispatch,
  gatewaySummaryEnabled,
  jevRoutingStatus,
  parseJevChunk,
  postocrContextEnabled,
  prepareGateDispatch,
  releaseGateDispatch,
  workerContract2,
  type JevGateStore,
} from "./jev-gate-control-plane";

/*
  Foundation internal dispatch endpoint for the Jev gate (K2 CDR wiring,
  2026-12-13): POST /api/internal/jev-gate/dispatch, actions
  prepare / complete / release, plus the read-only status
  ({ action: "status", workspaceKey }, same HMAC).

  The CDR worker (quarantine-sidecar/foundation-cdr-worker/src/ocr.ts,
  single-dispatch path only) calls prepare before postToReader, merges the
  returned gate headers into the reader request, then calls complete with
  the payload's gateReceipts, or release when the dispatch never reached
  the reader. Admission facts are read from the DB only
  (store.readAdmissionFacts); anything the CDR asserts about consent,
  transfer, or sensitivity in the request body is ignored.

  Auth: HMAC-SHA256 with FOUNDATION_JEV_GATE_HMAC over
  "jev-gate." + timestamp + "." + sha256hex(body), base64url, in
  x-tavonel-jev-gate-signature with x-tavonel-jev-gate-timestamp (ISO,
  300s freshness). Unset/short secret = champion: prepare answers
  { kind: "champion" } and complete/release are no-ops, so the endpoint is
  inert until both env vars are set. The gate context itself is signed
  with TAVONEL_OCR_HMAC, the secret the OCR worker already verifies;
  unset/short there is also champion, checked before any cap reserve.

  pageCount is unknown before the reader answers, so prepare reserves at
  the config maxPagesPerDocument cap and complete settles from the
  receipts, which corrects the reserve down to actual batch spend.
  operationKey is derived from documentId + inputSha256 (hashed, so it
  always fits the ledger's 200-char bound) and is identical across
  prepare/complete/release and across redeliveries of the same document.
*/

export const JEV_GATE_TIMESTAMP_HEADER = "x-tavonel-jev-gate-timestamp";
export const JEV_GATE_SIGNATURE_HEADER = "x-tavonel-jev-gate-signature";

const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,160}$/;
const INPUT_SHA256 = /^sha256:[a-f0-9]{64}$/;
const CAP_RESERVATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const FRESHNESS_MS = 300_000;
const MIN_SECRET_LENGTH = 32;

export type JevGateDispatchDeps = {
  env: Readonly<Record<string, string | undefined>>;
  store: JevGateStore;
  now?: () => Date;
};

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function champion(reasonCodes: readonly string[]): Response {
  return json({ kind: "champion", reasonCodes });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The action in an unverified body; used only by the unconfigured (champion) path. */
function jsonAction(bodyText: string): unknown {
  try {
    const body = JSON.parse(bodyText) as unknown;
    return isRecord(body) ? body.action : null;
  } catch {
    return null;
  }
}

function boundedString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length >= 1 && value.length <= max
    ? value
    : null;
}

/** Ledger idempotency key for one document attempt: documentId + inputSha256. */
export function jevGateOperationKey(documentId: string, inputSha256: string): string {
  const digest = createHash("sha256")
    .update(`${documentId}\n${inputSha256}`, "utf8")
    .digest("hex");
  return `jev-${digest}`;
}

function signatureMatches(
  secret: string,
  timestamp: string,
  bodyText: string,
  signature: string,
): boolean {
  const bodyDigest = createHash("sha256").update(bodyText, "utf8").digest("hex");
  const expected = createHmac("sha256", secret)
    .update(`jev-gate.${timestamp}.${bodyDigest}`, "utf8")
    .digest("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

type DispatchIdentity = {
  workspaceKey: string;
  documentId: string;
  inputSha256: string;
  operationKey: string;
};

function parseIdentity(body: Record<string, unknown>): DispatchIdentity | null {
  const workspaceKey = boundedString(body.workspaceKey, 64);
  const documentId = boundedString(body.documentId, 200);
  const inputSha256 = boundedString(body.inputSha256, 80);
  if (!workspaceKey || !WORKSPACE_KEY.test(workspaceKey)
      || !documentId || /[\u0000-\u001f\u007f]/.test(documentId)
      || !inputSha256 || !INPUT_SHA256.test(inputSha256)) {
    return null;
  }
  return {
    workspaceKey,
    documentId,
    inputSha256,
    operationKey: jevGateOperationKey(documentId, inputSha256),
  };
}

export async function handleJevGateDispatch(
  request: Request,
  deps: JevGateDispatchDeps,
): Promise<Response> {
  const now = deps.now ?? (() => new Date());
  let bodyText: string;
  try {
    bodyText = await request.text();
  } catch {
    return json({ ok: false, code: "BODY_UNREADABLE" }, 400);
  }
  if (bodyText.length > MAX_BODY_BYTES) {
    return json({ ok: false, code: "BODY_TOO_LARGE" }, 413);
  }
  const secret = (deps.env.FOUNDATION_JEV_GATE_HMAC ?? "").trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    // Unconfigured = champion. The CDR dispatches OCR exactly as today.
    const action = jsonAction(bodyText);
    return action === "complete" || action === "release"
      ? json({ ok: true, code: "GATE_UNCONFIGURED" })
      : champion(["GATE_UNCONFIGURED"]);
  }
  const timestamp = request.headers.get(JEV_GATE_TIMESTAMP_HEADER) ?? "";
  const signature = request.headers.get(JEV_GATE_SIGNATURE_HEADER) ?? "";
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)
      || Math.abs(now().getTime() - timestampMs) > FRESHNESS_MS
      || !signatureMatches(secret, timestamp, bodyText, signature)) {
    return json({ ok: false, code: "UNAUTHORIZED" }, 401);
  }
  // Parse only after the signature over the exact body text has been verified, so an
  // unauthenticated request cannot spend the JSON parser on up to MAX_BODY_BYTES.
  let body: unknown;
  try {
    body = JSON.parse(bodyText) as unknown;
  } catch {
    body = null;
  }
  const action = isRecord(body) ? body.action : null;
  if (isRecord(body) && action === "status") {
    const workspaceKey = boundedString(body.workspaceKey, 64);
    if (!workspaceKey || !WORKSPACE_KEY.test(workspaceKey)) {
      return json({ ok: false, code: "IDENTITY_INVALID" }, 400);
    }
    try {
      return json({ ok: true, status: await jevRoutingStatus({ store: deps.store, workspaceKey, now: now() }) });
    } catch {
      return json({ ok: false, code: "GATE_DISPATCH_FAILED" }, 500);
    }
  }
  if (!isRecord(body) || (action !== "prepare" && action !== "complete" && action !== "release")) {
    return json({ ok: false, code: "ACTION_INVALID" }, 400);
  }
  const identity = parseIdentity(body);
  if (!identity) {
    return json({ ok: false, code: "IDENTITY_INVALID" }, 400);
  }

  try {
    if (action === "release") {
      const released = await releaseGateDispatch({
        store: deps.store,
        workspaceKey: identity.workspaceKey,
        operationKey: identity.operationKey,
      });
      return json({ ok: released.ok, code: released.code });
    }

    const gatewayOn = gatewaySummaryEnabled(deps.env);
    const postocrOn = postocrContextEnabled(deps.env);
    if (action === "complete") {
      const capReservationId = boundedString(body.capReservationId, 128);
      const reservedMicro = body.reservedMicro;
      if (!capReservationId || !CAP_RESERVATION_ID.test(capReservationId)
          || !Number.isSafeInteger(reservedMicro) || (reservedMicro as number) < 0) {
        return json({ ok: false, code: "COMPLETE_INVALID" }, 400);
      }
      const rawResponseSha = typeof body.responseSha256 === "string"
        ? body.responseSha256.replace(/^sha256:/, "")
        : null;
      const versionKey = boundedString(body.versionKey, 200);
      // Split transmission: absent (or null, as before) = today's behaviour. A present but
      // malformed chunk, or one bound to another input, is refused with nothing stored; the
      // reader was already billed, so completeGateDispatch still settles the full reserve.
      const rawChunk = body.chunk ?? null;
      const chunk = rawChunk === null ? null : parseJevChunk(rawChunk);
      const chunkRefusal = rawChunk !== null && chunk === null ? "CHUNK_INVALID"
        : chunk && `sha256:${chunk.chunkSha256}` !== identity.inputSha256 ? "CHUNK_SHA_MISMATCH"
        : null;
      const completion = await completeGateDispatch({
        store: deps.store,
        workspaceKey: identity.workspaceKey,
        documentId: identity.documentId,
        versionKey,
        operationKey: identity.operationKey,
        capReservationId,
        reservedMicro: reservedMicro as number,
        gateReceipts: body.gateReceipts,
        responseSha256: rawResponseSha && HEX64.test(rawResponseSha) ? rawResponseSha : null,
        chunk: chunkRefusal ? null : chunk,
        chunkRefusal,
        // Flag OFF: these three keys are absent, so the call is identical to before.
        ...(gatewayOn
          ? {
            gatewaySummaryEnabled: true, gatewaySummary: body.gatewaySummary,
            gatewayMode: body.gatewayMode,
          }
          : {}),
        ...(postocrOn ? { postocrContextEnabled: true } : {}),
      });
      if (completion.gatewayCode) {
        // Summary refused after the reader was billed: the control plane booked the full reserve.
        return json({ ...completion, ok: false, code: completion.gatewayCode, settleCode: completion.code }, 422);
      }
      if (completion.chunkCode === "CHUNK_STORE_UNAVAILABLE") {
        // Transient: nothing stored, nothing settled; the sender retries complete.
        return json({ ...completion, ok: false, code: completion.chunkCode }, 503);
      }
      if (completion.chunkCode) {
        // Nothing was stored; the control plane settled the full reserve.
        return json({ ...completion, ok: false, code: completion.chunkCode, settleCode: completion.code },
          chunkRefusal ? 400 : 422);
      }
      return json({ ok: completion.settled, ...completion });
    }

    // prepare
    const ocrSecret = (deps.env.TAVONEL_OCR_HMAC ?? "").trim();
    if (ocrSecret.length < MIN_SECRET_LENGTH) {
      return champion(["SIGNING_UNCONFIGURED"]);
    }
    const bindingTimestamp = boundedString(body.timestamp, 64);
    const requestId = boundedString(body.requestId, 160);
    if (!bindingTimestamp || !Number.isFinite(Date.parse(bindingTimestamp))
        || !requestId || !REQUEST_ID.test(requestId)) {
      return champion(["BINDING_INVALID"]);
    }
    // Admission facts come from the DB only; the request cannot assert them.
    const facts = await deps.store.readAdmissionFacts(identity.workspaceKey);
    if (!facts) {
      return champion(["ADMISSION_FACTS_ABSENT"]);
    }
    const config = await deps.store.readConfig(identity.workspaceKey);
    if (!Number.isSafeInteger(config.maxPagesPerDocument)
        || config.maxPagesPerDocument < 1) {
      return champion(["PAGE_CAP_ZERO"]);
    }
    const plan = await prepareGateDispatch({
      store: deps.store,
      secret: ocrSecret,
      workspaceKey: identity.workspaceKey,
      facts,
      operationKey: identity.operationKey,
      // Page count is unknown pre-reader: reserve at the config cap;
      // settle from receipts corrects it. Text bytes per batch are also
      // unknown here and are dwarfed by the per-image token cap in the
      // reserve estimate; any underrun is flagged at settle.
      pageCount: config.maxPagesPerDocument,
      textBytesPerBatch: 0,
      binding: {
        timestamp: bindingTimestamp,
        requestId,
        inputSha256: identity.inputSha256,
      },
      now: now(),
      ...(gatewayOn ? { gatewaySummaryEnabled: true } : {}),
      ...(postocrOn ? { postocrContextEnabled: true } : {}),
      ...(workerContract2(deps.env) ? { workerContract2: true } : {}),
      // Only the CDR's in-line dispatch, whose OCR answer is the customer's result, says this.
      ...(body.applyRouting === true ? { applyRouting: true } : {}),
    });
    if (plan.kind === "champion") {
      return champion(plan.reasonCodes);
    }
    return json({
      kind: "gate",
      headers: plan.headers,
      capReservationId: plan.context.capReservationId,
      reservedMicro: plan.reservedMicro,
      operationKey: identity.operationKey,
    });
  } catch {
    // The CDR treats any failure as champion / best-effort; an unsettled
    // reservation is swept by jev_gate_expire.
    return json({ ok: false, code: "GATE_DISPATCH_FAILED" }, 500);
  }
}
