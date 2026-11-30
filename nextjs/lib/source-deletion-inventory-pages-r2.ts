import {
  FOUNDATION_R2_BUCKET,
  assertFoundationDeletionKey,
  type R2SignerEnv,
} from "./r2-synthetic-canary";
import {
  MAX_OBJECT_BYTES,
  MAX_WORLD_OBJECTS,
  decodeXml,
  documentPrefixes,
  signedRequest,
  validScope,
  type SourceInventoryObject,
} from "./source-deletion-inventory-r2";

/**
 * WO-LI-3: the paged form of `listFoundationSourceInventory`.
 *
 * The single-pass lister refuses a source past 512 objects or 1 GiB, which a source split into up
 * to 256 parts plus derived objects exceeds. This lists the same scans, in the same order, with the
 * same per-key checks, but one bounded page at a time from a cursor, so no one request or one
 * transaction ever holds the whole inventory. Nothing is widened: every prefix is still exactly a
 * document's own prefix, a World key is still listed as itself, and any key outside both refuses.
 */

/** Per batch: bounded by count and by bytes hashed, so one worker run has a predictable cost. */
export const INVENTORY_BATCH_MAX_OBJECTS = 32;
export const INVENTORY_BATCH_MAX_BYTES = 128 * 1024 * 1024;
/** Per source (named, not removed): the single attestation's 512 objects / 1 GiB become these. */
export const BATCHED_MAX_OBJECTS = 20_000;
export const BATCHED_MAX_TOTAL_BYTES = 16 * 1024 * 1024 * 1024;
/** A verification pass reads names and sizes only, so it pages wider (R2 returns at most 1000). */
export const VERIFY_PAGE_OBJECTS = 999;

export type InventoryCursor = { scan: number; after: string | null };

type Scan = { prefix: string; exact: boolean };

export type InventoryPage =
  | { ok: true; objects: SourceInventoryObject[]; nextCursor: InventoryCursor; done: boolean }
  | { ok: false; code: string };

/** The legacy scan order: documents sorted, each with its two prefixes, then World keys sorted. */
export function inventoryScans(
  workspaceKey: string,
  documentIds: readonly string[],
  worldObjectKeys: readonly string[],
): Scan[] {
  return [
    ...[...documentIds].sort().flatMap((documentId) =>
      documentPrefixes(workspaceKey, documentId).map((prefix) => ({ prefix, exact: false }))),
    ...[...worldObjectKeys].sort().map((prefix) => ({ prefix, exact: true })),
  ];
}

export async function listFoundationSourceInventoryPage(
  env: R2SignerEnv,
  workspaceKey: string,
  documentIds: readonly string[],
  worldObjectKeys: readonly string[],
  cursor: InventoryCursor | null,
  limits: { maxObjects: number; maxBytes: number } = {
    maxObjects: INVENTORY_BATCH_MAX_OBJECTS,
    maxBytes: INVENTORY_BATCH_MAX_BYTES,
  },
  fetcher: typeof fetch = fetch,
): Promise<InventoryPage> {
  if (env.bucket !== FOUNDATION_R2_BUCKET) return { ok: false, code: "BUCKET_NOT_FOUNDATION" };
  if (worldObjectKeys.length > MAX_WORLD_OBJECTS) return { ok: false, code: "SOURCE_INVENTORY_WORLD_LIMIT" };
  if (!validScope(workspaceKey, documentIds, worldObjectKeys)) {
    return { ok: false, code: "SOURCE_INVENTORY_SCOPE_INVALID" };
  }
  if (!Number.isSafeInteger(limits.maxObjects) || limits.maxObjects < 1 || limits.maxObjects > VERIFY_PAGE_OBJECTS) {
    return { ok: false, code: "SOURCE_INVENTORY_PAGE_LIMIT_INVALID" };
  }
  const scans = inventoryScans(workspaceKey, documentIds, worldObjectKeys);
  let scan = cursor?.scan ?? 0;
  let after = cursor?.after ?? null;
  // A cursor is the worker's own durable state, but it is still checked against the scans it
  // claims to continue: one that names no scan, or a key outside that scan's prefix, is refused.
  if (!Number.isSafeInteger(scan) || scan < 0 || scan > scans.length
      || (after !== null && (scan >= scans.length || !after.startsWith(scans[scan]!.prefix)))) {
    return { ok: false, code: "SOURCE_INVENTORY_CURSOR_INVALID" };
  }

  const objects: SourceInventoryObject[] = [];
  let bytes = 0;
  let position: InventoryCursor = cursor ?? { scan: 0, after: null };
  while (scan < scans.length) {
    const { prefix, exact } = scans[scan]!;
    const query: Record<string, string> = {
      "list-type": "2",
      "max-keys": exact ? "1" : String(limits.maxObjects + 1),
      prefix,
    };
    if (after !== null && !exact) query["start-after"] = after;
    if (exact && after !== null) {
      // An exact World key already answered (it is its own and only candidate).
      scan += 1;
      after = null;
      continue;
    }
    const canonicalQuery = Object.keys(query).sort()
      .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(query[name]!)}`).join("&");
    const response = await signedRequest(
      env, "GET", `/${env.bucket}`, canonicalQuery, new Date(), 15_000, fetcher,
    );
    if (!response?.ok) return { ok: false, code: "SOURCE_INVENTORY_LIST_FAILED" };
    const xml = await response.text();
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gi)) {
      const block = match[1] ?? "";
      const key = decodeXml(/<Key>([\s\S]*?)<\/Key>/i.exec(block)?.[1] ?? "");
      const rawSize = /<Size>(\d+)<\/Size>/i.exec(block)?.[1] ?? "";
      if (!key || !/^\d+$/.test(rawSize)) return { ok: false, code: "SOURCE_INVENTORY_LIST_INVALID" };
      // A longer key that merely starts with the World key belongs to no one named here.
      if (exact && key !== prefix) continue;
      const sizeBytes = Number(rawSize);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_OBJECT_BYTES) {
        return { ok: false, code: "SOURCE_INVENTORY_OBJECT_TOO_LARGE" };
      }
      if (!key.startsWith(prefix) || assertFoundationDeletionKey(env.bucket, workspaceKey, key)) {
        return { ok: false, code: "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE" };
      }
      if (after !== null && key <= after) return { ok: false, code: "SOURCE_INVENTORY_LIST_INVALID" };
      if (objects.length >= limits.maxObjects
          || (objects.length > 0 && bytes + sizeBytes > limits.maxBytes)) {
        return { ok: true, objects, nextCursor: position, done: false };
      }
      objects.push({ key, sizeBytes });
      bytes += sizeBytes;
      position = { scan, after: key };
    }
    // `max-keys` is one past the page, so a truncated answer always meets the capacity check above.
    // Reaching here truncated means the listing disagreed with its own limit: refuse, never skip.
    if (!exact && /<IsTruncated>true<\/IsTruncated>/i.test(xml)) {
      return { ok: false, code: "SOURCE_INVENTORY_LIST_INVALID" };
    }
    scan += 1;
    after = null;
  }
  return { ok: true, objects, nextCursor: { scan: scans.length, after: null }, done: true };
}
