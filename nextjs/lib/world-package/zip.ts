/*
  WO-CN-01 — the zip container, read the way tavonel-verify-export.mjs reads it, split into the two steps a streaming
  reader needs: look at the central directory (cheap, trusts nothing), then inflate each entry under the size the directory
  declared. Nothing is written to disk; no entry is inflated until `checkDescriptors` has accepted every name and size.

  Stored (0) and deflate (8) only; no ZIP64, no multi-disk, no encryption: the published verifier refuses them too, so a
  package this reader opens is one the published verifier can open.
*/
import { inflateRawSync } from "node:zlib";
import { checkDescriptors } from "./paths";
import { WORLD_PACKAGE_LIMITS as LIMITS } from "./types";
import type { EntryDescriptor, Failure, PackageEntry } from "./types";

export type ZipDescriptor = EntryDescriptor & { method: number; flags: number; localOffset: number };

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

class ZipError extends Error {
  constructor(readonly code: "ZIP_MALFORMED" | "ZIP_UNSUPPORTED", message: string) { super(message); }
}

export function inspectZipCentralDirectory(archive: Uint8Array): ZipDescriptor[] {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  if (archive.byteLength < 22) throw new ZipError("ZIP_MALFORMED", "ZIP end record is missing");
  let eocd = -1;
  for (let offset = archive.byteLength - 22; offset >= Math.max(0, archive.byteLength - 65_557); offset -= 1) {
    if (u32(offset) === EOCD) { eocd = offset; break; }
  }
  if (eocd < 0) throw new ZipError("ZIP_MALFORMED", "ZIP end record is missing");
  const entryCount = u16(eocd + 10);
  const centralSize = u32(eocd + 12);
  const centralOffset = u32(eocd + 16);
  if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0 || u16(eocd + 8) !== entryCount) throw new ZipError("ZIP_UNSUPPORTED", "multi-disk ZIP");
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new ZipError("ZIP_UNSUPPORTED", "ZIP64");
  if (entryCount === 0) throw new ZipError("ZIP_MALFORMED", "no entries");
  // Counted before anything is walked: a directory that claims 65,535 entries is refused without reading them.
  if (entryCount > LIMITS.maxEntries + 64) throw new ZipError("ZIP_MALFORMED", "entry count past the limit");
  if (centralOffset + centralSize !== eocd) throw new ZipError("ZIP_MALFORMED", "central directory bounds");

  const found: ZipDescriptor[] = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > eocd || u32(offset) !== CENTRAL) throw new ZipError("ZIP_MALFORMED", "central directory entry");
    const madeBy = u16(offset + 4) >>> 8;
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const compressedSize = u32(offset + 20);
    const uncompressedSize = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const recordLength = 46 + nameLength + u16(offset + 30) + u16(offset + 32);
    const attributes = u32(offset + 38);
    if (offset + recordLength > eocd || nameLength === 0) throw new ZipError("ZIP_MALFORMED", "entry bounds");
    if (method !== 0 && method !== 8) throw new ZipError("ZIP_UNSUPPORTED", "compression method");
    if (u16(offset + 34) !== 0 || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) throw new ZipError("ZIP_UNSUPPORTED", "ZIP64 entry");
    const path = new TextDecoder("utf-8", { fatal: false }).decode(archive.subarray(offset + 46, offset + 46 + nameLength));
    const unixMode = madeBy === 3 ? attributes >>> 16 : 0;
    const symlink = (unixMode & 0xf000) === 0xa000 || (attributes & 0x400) !== 0; // POSIX S_IFLNK, or the DOS reparse-point bit
    const directory = path.endsWith("/") || (unixMode & 0xf000) === 0x4000;
    found.push({
      path, kind: symlink ? "symlink" : directory ? "directory" : "file", uncompressedSize, compressedSize,
      encrypted: (flags & 1) !== 0, method, flags, localOffset: u32(offset + 42),
    });
    offset += recordLength;
  }
  if (offset !== eocd) throw new ZipError("ZIP_MALFORMED", "trailing data in the central directory");
  return found;
}

/**
  Archive -> entries, or the refusal that stopped it. `failures` is empty exactly when `entries` is the whole package.
  Each entry is inflated with the directory's declared size as a hard ceiling (a twelve-byte entry cannot become gigabytes).
*/
export function readZipPackage(archive: Uint8Array): { entries: PackageEntry[]; failures: Failure[] } {
  let descriptors: ZipDescriptor[];
  try {
    descriptors = inspectZipCentralDirectory(archive);
  } catch (error) {
    if (error instanceof ZipError) return { entries: [], failures: [{ code: error.code, detail: error.message }] };
    return { entries: [], failures: [{ code: "ZIP_MALFORMED", detail: "unreadable central directory" }] };
  }
  const failures = checkDescriptors(descriptors, archive.byteLength);
  if (failures.length > 0) return { entries: [], failures };

  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const entries: PackageEntry[] = [];
  for (const descriptor of descriptors) {
    if (descriptor.kind === "directory") continue;
    const header = descriptor.localOffset;
    if (header + 30 > archive.byteLength || view.getUint32(header, true) !== LOCAL) {
      return { entries: [], failures: [{ code: "ZIP_MALFORMED", path: descriptor.path, detail: "local header" }] };
    }
    const nameLength = view.getUint16(header + 26, true);
    const extraLength = view.getUint16(header + 28, true);
    const localPath = new TextDecoder("utf-8", { fatal: false }).decode(archive.subarray(header + 30, header + 30 + nameLength));
    if (view.getUint16(header + 8, true) !== descriptor.method || localPath !== descriptor.path) {
      return { entries: [], failures: [{ code: "ZIP_MALFORMED", path: descriptor.path, detail: "local and central headers disagree" }] };
    }
    const start = header + 30 + nameLength + extraLength;
    const end = start + (descriptor.compressedSize ?? 0);
    if (end > archive.byteLength) return { entries: [], failures: [{ code: "ZIP_MALFORMED", path: descriptor.path, detail: "truncated entry" }] };
    const raw = archive.subarray(start, end);
    let bytes: Uint8Array;
    try {
      bytes = descriptor.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, descriptor.uncompressedSize) });
    } catch {
      return { entries: [], failures: [{ code: "ENTRY_SIZE_DISAGREES", path: descriptor.path, detail: "inflates past its declared size" }] };
    }
    if (bytes.byteLength !== descriptor.uncompressedSize) {
      return { entries: [], failures: [{ code: "ENTRY_SIZE_DISAGREES", path: descriptor.path }] };
    }
    entries.push({
      path: descriptor.path, bytes, kind: "file", declaredSize: descriptor.uncompressedSize,
      ...(descriptor.compressedSize !== undefined ? { compressedSize: descriptor.compressedSize } : {}),
    });
  }
  return { entries, failures: [] };
}
