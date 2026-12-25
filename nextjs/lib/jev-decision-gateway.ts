/*
  TypeScript port of the parts of workers/foundation-ocr-gpu/jev_decision_gateway.py that a text-only
  placement uses: G7 kill switch, G0 admission, G1 pin (`preCall`), G5 fail-up and G8 ledger (`settle`).
  G4 expected loss is `routeOf` in ask-claim-verify.ts. Not ported: G2, G3 and the G6 re-ask (no
  placement here needs them, so `maxCalls` is always 1). Reason codes are the Python ones.

  Pure: no network, no clock, no env read except the one NAME below.

  Two places are stricter than or differ from the Python: G0 sizes the request text in bytes instead of a
  page image, and a response without a token count books the spend as unknown (-1) instead of zero.
*/

export const GATEWAY_ENV_ENABLED = "TAVONEL_JEV_GATEWAY_SHADOW_ENABLED"; // exact "true" = SHADOW
export const GATEWAY_SCHEMA = "tavonel.jev_decision_gateway.v1" as const;

type Env = Readonly<Record<string, string | undefined>>;

/** `private`, `sensitive` and `injectionSuspect` must each be a confirmed `false`: unknown is refused. */
export type GatewayRequest = Readonly<{
  private?: boolean;
  sensitive?: boolean;
  injectionSuspect?: boolean;
  sizeBytes: number;
  maxSizeBytes: number;
  capReservationId: string | null;
}>;

export type GatewayPin = Readonly<{
  modelId: string;
  promptSha256: string;
  schemaSha256: string;
  priceSnapshot: Readonly<{ date: string; revision: string; promptUsdPerToken: string; completionUsdPerToken: string }>;
}>;

export type Usage = Readonly<{ inputTokens: number; outputTokens: number }>;

export function gatewayEnabled(env: Env): boolean {
  return env[GATEWAY_ENV_ENABLED] === "true";
}

function admission(request: GatewayRequest): string[] {
  const why: string[] = [];
  if (request.private !== false || request.sensitive !== false) why.push("G0_PRIVACY_REFUSED_OR_UNKNOWN");
  if (request.injectionSuspect !== false) why.push("G0_INJECTION_SUSPECT_OR_UNKNOWN");
  if (!Number.isInteger(request.sizeBytes) || request.sizeBytes <= 0) why.push("G0_SIZE_UNKNOWN");
  else if (request.sizeBytes > request.maxSizeBytes) why.push("G0_PAGE_TOO_LARGE");
  if (!request.capReservationId?.trim()) why.push("G0_NO_CAP_RESERVATION");
  return why;
}

/** Decimal price string as an integer count of 1e-12 USD, so spend rounds up exactly. Null if not a positive price. */
function picoUsd(price: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,12}))?$/.exec(price);
  if (!match) return null;
  const value = BigInt(match[1]! + (match[2] ?? "").padEnd(12, "0"));
  return value > BigInt(0) ? value : null;
}

export function pinCheck(pin: GatewayPin, responseModel?: unknown): string[] {
  const why: string[] = [];
  if (!pin.modelId.trim()) why.push("G1_MODEL_ID");
  else if (responseModel !== undefined && !(typeof responseModel === "string" && responseModel.startsWith(pin.modelId))) {
    why.push("G1_MODEL_DRIFT");
  }
  if (!/^[0-9a-f]{64}$/.test(pin.promptSha256)) why.push("G1_PROMPT_SHA");
  if (!/^[0-9a-f]{64}$/.test(pin.schemaSha256)) why.push("G1_SCHEMA_SHA");
  const snap = pin.priceSnapshot;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snap.date) || Number.isNaN(Date.parse(snap.date))) why.push("G1_PRICE_DATE");
  if (!snap.revision.trim() || picoUsd(snap.promptUsdPerToken) === null || picoUsd(snap.completionUsdPerToken) === null) {
    why.push("G1_PRICE_VALUES");
  }
  return why;
}

/** Micro-USD, rounded up. -1 means unknown (no usable token count or price), which is never treated as zero. */
export function spendMicroUsd(usage: Usage | null, pin: GatewayPin): number {
  const input = picoUsd(pin.priceSnapshot.promptUsdPerToken);
  const output = picoUsd(pin.priceSnapshot.completionUsdPerToken);
  const counts = usage ? [usage.inputTokens, usage.outputTokens] : [];
  if (input === null || output === null || counts.length === 0 || counts.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    return -1;
  }
  const pico = BigInt(usage!.inputTokens) * input + BigInt(usage!.outputTokens) * output;
  return Number((pico + BigInt(999_999)) / BigInt(1_000_000));
}

/** G7 then G0 then G1. `allowed` is the only license to make the one provider call. */
export function preCall(request: GatewayRequest, pin: GatewayPin, env: Env): { allowed: boolean; reasons: string[] } {
  if (!gatewayEnabled(env)) return { allowed: false, reasons: ["G7_KILL_SWITCH_OFF"] };
  const reasons = [...admission(request), ...pinCheck(pin)];
  return { allowed: reasons.length === 0, reasons };
}
