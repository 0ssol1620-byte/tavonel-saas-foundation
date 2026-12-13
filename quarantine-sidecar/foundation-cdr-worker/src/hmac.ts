const encoder = new TextEncoder();

export const HMAC_MIN_LENGTH = 32;

export function bytesToUnpaddedBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export async function sha256Hex(data: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256DigestHeader(data: BufferSource): Promise<string> {
  return `sha256:${await sha256Hex(data)}`;
}

export async function cdrRequestSignature(
  secret: string,
  timestamp: string,
  requestId: string,
  inputSha256: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${requestId}.${inputSha256}`));
  return bytesToUnpaddedBase64Url(new Uint8Array(mac));
}

/**
 * Signature for the foundation Jev gate dispatch endpoint
 * (nextjs/lib/jev-gate-dispatch-handler.ts): HMAC over
 * "jev-gate." + timestamp + "." + sha256hex(body), base64url. The body
 * digest binds the action and identity; the timestamp bounds replay.
 */
export async function jevGateRequestSignature(
  secret: string,
  timestamp: string,
  bodySha256Hex: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC", key, encoder.encode(`jev-gate.${timestamp}.${bodySha256Hex}`));
  return bytesToUnpaddedBase64Url(new Uint8Array(mac));
}

export function hmacSecretIsConfigured(secret: string | undefined | null): boolean {
  return typeof secret === "string" && secret.trim().length >= HMAC_MIN_LENGTH;
}