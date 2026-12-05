/*
  WO-CN-01 — path safety and the container-level limits. Pure; it looks at names and sizes, never at content, so a
  streaming reader can run `checkDescriptors` over a zip's central directory before it inflates a byte.

  Threat T-3 / T-4 / T-8 (receipts/WO-DESIGN-CONNECT/THREAT.md): traversal, absolute and drive paths, backslashes, NUL, device
  names, 8.3 short names, hidden files, case and normalization collisions, symlinks, bombs.
*/
import { WORLD_PACKAGE_LIMITS as LIMITS, PACKAGE_ROOTS } from "./types";
import type { EntryDescriptor, Failure } from "./types";

// Tested after NFKC, so superscript digits (COM¹) and fullwidth letters fold to the name Windows reserves them under.
const DEVICE_STEM = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9]|lpt[0-9])$/i;
// Control characters, DEL, bidi overrides and isolates, zero-width and BOM: names that read as something they are not.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/;
const WINDOWS_FORBIDDEN = /[\\:*?"<>|]/;
const SHORT_NAME = /~\d/;
const ROOT_DIRECTORIES: ReadonlySet<string> = new Set(PACKAGE_ROOTS.filter((root) => !root.includes(".")));
const ROOT_FILES: ReadonlySet<string> = new Set(PACKAGE_ROOTS.filter((root) => root.includes(".")));

export type PathProblem = "PATH_UNSAFE" | "PATH_RESERVED_NAME" | "PATH_TOO_LONG" | "PATH_ROOT_UNKNOWN";

/** A size or count: a finite, non-negative, safe integer. NaN, Infinity, -1, 1.5, 2**53, strings and null are not. */
export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function pathProblem(path: unknown): PathProblem | null {
  if (typeof path !== "string" || path.length === 0) return "PATH_UNSAFE";
  if (path.length > LIMITS.maxPathLength) return "PATH_TOO_LONG";
  if (INVISIBLE.test(path) || WINDOWS_FORBIDDEN.test(path) || path.startsWith("/")) return "PATH_UNSAFE";
  if (path !== path.normalize("NFC")) return "PATH_UNSAFE";
  const segments = path.split("/");
  if (segments.length > LIMITS.maxPathDepth) return "PATH_UNSAFE";
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return "PATH_UNSAFE";
    if (segment.length > LIMITS.maxSegmentLength) return "PATH_TOO_LONG";
    // Windows drops trailing dots and spaces and judges the stem before the first dot, so "CON .txt" and "NUL." are devices too.
    const stem = (segment.split(".")[0] ?? "").normalize("NFKC").trimEnd();
    if (segment.startsWith(".") || /[. \u00a0\u3000]$/.test(segment) || DEVICE_STEM.test(stem) || SHORT_NAME.test(segment)) return "PATH_RESERVED_NAME";
  }
  const [root] = segments;
  const known = segments.length === 1 ? ROOT_FILES.has(root ?? "") : ROOT_DIRECTORIES.has(root ?? "");
  return known ? null : "PATH_ROOT_UNKNOWN";
}

/** Two names a case-insensitive or normalizing file system would treat as one. */
export function collisionKey(path: string) {
  return path.normalize("NFKC").toLowerCase();
}

/**
  Everything that can be decided from names and sizes. Returns early on the count and total, which are the cheap
  bomb signals, before it spends time on every entry.
*/
export function checkDescriptors(descriptors: readonly EntryDescriptor[], archiveBytes?: number): Failure[] {
  // Every comparison below is false for NaN, so a number that is not a count is refused before any of them runs.
  const invalid: Failure[] = [];
  if (archiveBytes !== undefined && !isCount(archiveBytes)) invalid.push({ code: "SIZE_INVALID", detail: "archive size" });
  for (const descriptor of descriptors) {
    if (!isCount(descriptor.uncompressedSize) || (descriptor.compressedSize !== undefined && !isCount(descriptor.compressedSize))) {
      invalid.push({ code: "SIZE_INVALID", path: descriptor.path });
    }
  }
  if (invalid.length > 0) return invalid;
  const failures: Failure[] = [];
  if (archiveBytes !== undefined && archiveBytes > LIMITS.maxArchiveBytes) {
    return [{ code: "ARCHIVE_TOO_LARGE", detail: `${archiveBytes} bytes` }];
  }
  const files = descriptors.filter((descriptor) => descriptor.kind !== "directory");
  if (files.length > LIMITS.maxEntries) {
    return [{ code: "ENTRY_COUNT_EXCEEDED", detail: `${files.length} entries` }];
  }
  let total = 0;
  for (const descriptor of descriptors) total += descriptor.uncompressedSize;
  if (total > LIMITS.maxUncompressedBytes) {
    return [{ code: "UNCOMPRESSED_TOTAL_EXCEEDED", detail: `${total} bytes` }];
  }
  if (archiveBytes !== undefined && total >= LIMITS.ratioFloorBytes && total / Math.max(1, archiveBytes) > LIMITS.maxArchiveRatio) {
    failures.push({ code: "DECOMPRESSION_RATIO_EXCEEDED", detail: `archive expands ${Math.round(total / Math.max(1, archiveBytes))}x` });
  }
  const seen = new Set<string>();
  for (const descriptor of descriptors) {
    const name = descriptor.kind === "directory" ? descriptor.path.replace(/\/$/, "") : descriptor.path;
    if (descriptor.kind === "symlink") failures.push({ code: "ENTRY_SYMLINK", path: descriptor.path });
    if (descriptor.encrypted) failures.push({ code: "ENCRYPTED_ENTRY", path: descriptor.path });
    // A bare root directory entry ("source/") is how zip writers announce a folder; everything else is judged like a file.
    const problem = descriptor.kind === "directory" && ROOT_DIRECTORIES.has(name) ? null : pathProblem(name);
    if (problem) failures.push({ code: problem, path: descriptor.path });
    if (descriptor.kind === "directory") continue;
    const key = collisionKey(name);
    if (seen.has(key)) failures.push({ code: "PATH_DUPLICATE", path: descriptor.path });
    seen.add(key);
    if (descriptor.uncompressedSize > LIMITS.maxEntryBytes) {
      failures.push({ code: "ENTRY_TOO_LARGE", path: descriptor.path, detail: `${descriptor.uncompressedSize} bytes` });
    }
    if (descriptor.compressedSize !== undefined && descriptor.uncompressedSize >= LIMITS.ratioFloorBytes
      && descriptor.uncompressedSize / Math.max(1, descriptor.compressedSize) > LIMITS.maxEntryRatio) {
      failures.push({ code: "DECOMPRESSION_RATIO_EXCEEDED", path: descriptor.path,
        detail: `${Math.round(descriptor.uncompressedSize / Math.max(1, descriptor.compressedSize))}x` });
    }
  }
  return failures;
}
