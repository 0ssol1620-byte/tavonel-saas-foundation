import { NextResponse } from "next/server";
import { connectBridgeEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectNotFound, connectRefusal, connectStoreRefusal, hashedClientKey, makeKeyLimiter } from "@/lib/connect/connect-http";
import { readBoundedJson } from "@/lib/enterprise-http";
import { SOURCE_GRANT_STATUS, pollDeviceLogin } from "@/lib/source-grants";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 1_024;
// The store enforces the interval per code (slow_down); this bounds one address across codes: the Bridge polls every 5 s (12 a minute), so 30 leaves room
// for a few computers behind one office address and refuses a script that tries codes. Per instance, hashed key, fails closed when its table is full.
const allowPoll = makeKeyLimiter(30, 60_000);

/*
  POST /api/v1/ingest/device/poll (WO-CN-05). The Bridge asks whether its login was allowed: `{ deviceCode }`. While the person has
  not decided the answer is `pending` (200) or `slow_down` (200, a longer wait); a declined, expired or already-used code is a refusal.
  When it was allowed, the answer carries the Bridge credential -- once. The code is single use: a second poll mints nothing
  (409 DEVICE_CODE_USED). The credential is no-store and never logged. Flag off: 404.
*/
export async function POST(request: Request) {
  if (!connectBridgeEnabled()) return connectNotFound();
  if (!allowPoll(hashedClientKey(request))) return connectStoreRefusal("RATE_LIMITED", 429);
  const body = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const value = body.value;
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).join() !== "deviceCode") return connectRefusal("INPUT_INVALID", 400);
  const polled = await pollDeviceLogin({ deviceCode: (value as { deviceCode: unknown }).deviceCode });
  if (!polled.ok) return connectStoreRefusal(polled.code, SOURCE_GRANT_STATUS[polled.code]);
  if (polled.status === "approved") {
    const { ok: _ok, status: _status, ...rest } = polled;
    return NextResponse.json({ code: "DEVICE_LOGIN_APPROVED", ...rest }, { headers: NO_STORE });
  }
  return NextResponse.json({ code: "DEVICE_LOGIN_PENDING", status: polled.status, intervalSeconds: polled.intervalSeconds }, { headers: NO_STORE });
}
