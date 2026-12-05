import { NextResponse } from "next/server";
import { connectBridgeEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, hashedClientKey, connectNotFound, connectRefusal, connectStoreRefusal, makeKeyLimiter } from "@/lib/connect/connect-http";
import { readBoundedJson } from "@/lib/enterprise-http";
import { SOURCE_GRANT_STATUS, startDeviceLogin } from "@/lib/source-grants";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 1_024;
// Ten starts a minute per address per instance: the Bridge starts one. The store's own cap of waiting codes bounds the rest.
const allowStart = makeKeyLimiter(10, 60_000);

/*
  POST /api/v1/ingest/device/start (WO-CN-05; design 4.1). The Bridge asks for a login: `{ deviceLabel }` in, a device code (kept
  by the Bridge, never shown) and a short user code (typed by the person at the approval page) out. Accepts no credential, grants no
  tenant privilege: the code means nothing until a signed-in owner or administrator allows it, and it expires in ten minutes.
  Flag off: 404, identical to a route that does not exist.
*/
export async function POST(request: Request) {
  if (!connectBridgeEnabled()) return connectNotFound();
  if (!allowStart(hashedClientKey(request))) return connectStoreRefusal("RATE_LIMITED", 429);
  const body = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const value = body.value;
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).join() !== "deviceLabel") return connectRefusal("INPUT_INVALID", 400);
  const started = await startDeviceLogin({ deviceLabel: (value as { deviceLabel: unknown }).deviceLabel });
  if (!started.ok) return connectStoreRefusal(started.code, SOURCE_GRANT_STATUS[started.code]);
  return NextResponse.json({
    code: "DEVICE_LOGIN_STARTED", deviceCode: started.deviceCode, userCode: started.userCode, verificationPath: started.verificationPath,
    expiresInSeconds: started.expiresInSeconds, intervalSeconds: started.intervalSeconds,
  }, { status: 201, headers: NO_STORE });
}
