/**
 * discover_local_sources: counts what is in a folder on this computer, and says nothing else about it.
 *
 * This module is part of the npm package only. It is deliberately not in tavonel-mcp.mjs, whose TOOLS table the
 * hosted MCP server imports: a tool that reads a disk must not be reachable there.
 *
 * The rules, each covered by scripts/local-discovery.test.mjs:
 *
 *   - Nothing is scanned until the operator names folders in TAVONEL_LOCAL_ROOTS. A `path` argument can only narrow
 *     that scope. A model reading hostile documents can be talked into calling any tool with any argument.
 *   - The result holds counts and sizes. No file name, folder name or path, no file content, no error text from the
 *     file system (it carries paths). Extensions come from a fixed list; anything else is "other".
 *   - This module opens no socket and writes no file.
 *   - Links are never followed. Sensitive, hidden, system and dependency entries are skipped by name and never opened.
 *   - Depth, entry count, time and hashed bytes are all bounded, and a result that hit a bound says so.
 *
 * File content is read for one thing: files of equal size are hashed on this computer to count exact duplicates.
 * `detect_duplicates: false` turns that off, and then no file is opened at all.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const LOCAL_TOOL_NAME = "discover_local_sources";
export const LOCAL_ROOTS_ENV = "TAVONEL_LOCAL_ROOTS";

/** Kept equal to shared/qualifiedDocumentInputs.ts by nextjs/lib/mcp-local-discovery.test.ts. */
export const UPLOADABLE_EXTENSIONS = Object.freeze([
  "pdf", "docx", "xlsx", "pptx", "odt", "ods", "odp", "jpg", "jpeg", "png", "tif", "tiff", "gif", "md", "txt", "csv", "json",
]);
/** Kept equal to shared/intakeCeiling.ts by the same test. A larger file is refused at upload. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Kept equal to shared/nativeTextInputs.ts: a text source above this is refused at upload. */
export const MAX_TEXT_UPLOAD_BYTES = 5 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set(["md", "txt", "csv", "json"]);
const byteCeiling = (extension) => (TEXT_EXTENSIONS.has(extension) ? MAX_TEXT_UPLOAD_BYTES : MAX_UPLOAD_BYTES);

/** Named in the result so a person sees why they are not counted as uploadable. Everything else is "other". */
const KNOWN_UNSUPPORTED = new Set([
  "tsv", "jsonl", "xml", "yaml", "yml", "html", "htm", "rtf", "eml", "msg",
  "doc", "xls", "ppt", "hwp", "hwpx", "pages", "numbers", "key", "epub", "bmp", "webp", "heic", "svg",
  "zip", "7z", "rar", "tar", "gz", "mp3", "wav", "mp4", "mov", "avi", "dwg", "dxf", "psd", "ai",
  "exe", "dll", "msi", "iso", "js", "ts", "py", "java", "c", "cpp", "go", "rs", "sql", "log",
]);

/** A rough size-per-page guess for uploadable types. Images count as one page each. Text is billed per 3,000 characters. */
const BYTES_PER_PAGE = { pdf: 100 * 1024, docx: 15 * 1024, odt: 15 * 1024, xlsx: 20 * 1024, ods: 20 * 1024, pptx: 150 * 1024, odp: 150 * 1024, md: 3000, txt: 3000, csv: 3000, json: 3000 };

export const LIMITS = Object.freeze({
  defaultDepth: 8,
  maxDepth: 16,
  defaultEntries: 10_000,
  maxEntries: 50_000,
  timeMs: 20_000,
  hashBytes: 512 * 1024 * 1024,
});

/* ------------------------------------------------------------------- names that are never opened */

const SENSITIVE_DIRS = new Set([
  ".ssh", ".aws", ".azure", ".gcloud", ".gnupg", ".kube", ".docker", ".git", ".hg", ".svn", ".config", ".password-store",
  "appdata", "application data", "keychains", "cookies", "private keys", "ssh", "gnupg",
]);
const DEPENDENCY_OR_SYSTEM_DIRS = new Set([
  "node_modules", "__pycache__", "venv", "site-packages", "$recycle.bin", "system volume information", "$windows.~bt",
  "windows", "program files", "program files (x86)", "programdata",
]);
const SENSITIVE_NAME = new RegExp(
  [
    "^\\.env", "\\.env$",
    "^id_(rsa|dsa|ecdsa|ed25519)",
    "\\.(pem|key|ppk|pfx|p12|p8|jks|keystore|kdbx|kdb|agilekeychain|keychain|keychain-db|gpg|pgp|asc|ovpn|rdp|crt|cer|der|wallet)$",
    "^(wallet\\.dat|login data|web data|logins\\.json|key[34]\\.db)$",
    "^cookies", "password", "passwd", "passphrase", "credential", "secret", "private[ _.-]?key",
    "(api|access|auth|refresh)[ _.-]?(key|token)", "service[ _.-]?account", "recovery[ _.-]?(code|phrase|key)", "seed[ _.-]?phrase",
    // Exports by name, kept in step with the source agent's exclusion policy (version 6).
    "(cookies|logins|wallet|mnemonics?)\\.(txt|csv|json)$",
    "^(keys|vault)\\.(txt|csv|json)$", "^tokens\\.(txt|csv)$",
    "^mnemonics?\\.md$", "wallet[ _-]mnemonic.*\\.(md|txt|csv|json)$", "mnemonic[ _-]phrase.*\\.(md|txt|csv|json)$",
    "비밀번호", "패스워드", "암호", "인증서", "계정[ _]?정보", "주민[ _]?등록",
  ].join("|"),
  "i",
);

/** Why an entry is skipped by its name, or null. A directory and a file are judged by the same words. */
export function nameExclusion(name, isDirectory) {
  // macOS hands back decomposed Korean; the words above are composed.
  const plain = name.normalize("NFKC").toLowerCase().replace(/[. ]+$/, "");
  if ((isDirectory && SENSITIVE_DIRS.has(plain)) || SENSITIVE_NAME.test(plain)) return "sensitive";
  if (isDirectory && DEPENDENCY_OR_SYSTEM_DIRS.has(plain)) return "dependency_or_system";
  if (name.startsWith(".") || name.startsWith("~$")) return "hidden";
  return null;
}

/* --------------------------------------------------------------------------------------- roots */

class Refusal extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** A UNC or device path. Resolving one reaches over the network, so it is refused before any file system call. */
const isNetworkPath = (value) => /^[\\/]{2}/.test(value);

function systemPrefixes(home) {
  if (process.platform === "win32") {
    return [process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData].filter(Boolean);
  }
  return ["/etc", "/usr", "/bin", "/sbin", "/lib", "/boot", "/dev", "/proc", "/sys", "/var", "/private/etc", "/private/var",
    "/System", "/Library", path.join(home, "Library")];
}

/** A configured folder, resolved, or the reason it is refused. */
async function checkRoot(configured, home) {
  if (isNetworkPath(configured)) return { reason: "network_path" };
  if (!path.isAbsolute(configured)) return { reason: "not_absolute" };
  let resolved;
  try {
    resolved = await realpath(configured);
    if (!(await stat(resolved)).isDirectory()) return { reason: "not_a_directory" };
  } catch {
    return { reason: "not_readable" };
  }
  if (isNetworkPath(resolved)) return { reason: "network_path" };
  if (path.parse(resolved).root === resolved) return { reason: "whole_drive" };
  if (within(resolved, home)) return { reason: "home_folder_or_above" };
  if (systemPrefixes(home).some((prefix) => within(prefix, resolved))) return { reason: "system_folder" };
  const segments = resolved.slice(path.parse(resolved).root.length).split(path.sep).filter(Boolean);
  if (segments.some((segment) => nameExclusion(segment, true))) return { reason: "sensitive_hidden_or_system_folder" };
  return { resolved };
}

/* ---------------------------------------------------------------------------------------- scan */

const integer = (value, name, fallback, max) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Refusal("INPUT_INVALID", `${name} must be an integer from 1 to ${max}`);
  return value;
};

function parseArguments(input) {
  const value = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  for (const key of Object.keys(value)) {
    if (!["path", "max_depth", "max_files", "detect_duplicates"].includes(key)) {
      // The key is not echoed: it is whatever the caller sent.
      throw new Refusal("INPUT_INVALID", `${LOCAL_TOOL_NAME} takes path, max_depth, max_files and detect_duplicates`);
    }
  }
  if (value.path !== undefined && (typeof value.path !== "string" || value.path.length === 0 || value.path.includes("\0"))) {
    throw new Refusal("INPUT_INVALID", "path must be a non-empty string");
  }
  if (value.detect_duplicates !== undefined && typeof value.detect_duplicates !== "boolean") {
    throw new Refusal("INPUT_INVALID", "detect_duplicates must be true or false");
  }
  return {
    path: value.path,
    maxDepth: integer(value.max_depth, "max_depth", LIMITS.defaultDepth, LIMITS.maxDepth),
    maxFiles: integer(value.max_files, "max_files", LIMITS.defaultEntries, LIMITS.maxEntries),
    detectDuplicates: value.detect_duplicates ?? true,
  };
}

/** The one folder `path` names, which has to sit inside an allowed root and pass the same name rules on the way. */
async function narrow(requested, roots) {
  // One answer for "outside" and for "does not exist", so the tool cannot be used to ask what is on the disk.
  const refused = () => new Refusal("PATH_NOT_ALLOWED", `path must be an existing folder inside ${LOCAL_ROOTS_ENV}, outside sensitive, hidden and system folders`);
  if (isNetworkPath(requested) || !path.isAbsolute(requested)) throw refused();
  let resolved;
  try {
    resolved = await realpath(requested);
    if (!(await stat(resolved)).isDirectory()) throw refused();
  } catch {
    throw refused();
  }
  const root = roots.find((candidate) => within(candidate, resolved));
  if (!root) throw refused();
  const below = path.relative(root, resolved).split(path.sep).filter(Boolean);
  if (below.some((segment) => nameExclusion(segment, true))) throw refused();
  return resolved;
}

/** sha256 of a regular file that is still the one that was listed, or null. */
async function hashFile(file, expired) {
  let handle;
  try {
    const listed = await lstat(file.full);
    if (!listed.isFile() || listed.size !== file.size) return null;
    handle = await open(file.full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    // Swapped between the check and the open (a link put in its place): do not read it.
    if (!opened.isFile() || opened.ino !== listed.ino || opened.dev !== listed.dev) return null;
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    while (position < file.size) {
      if (expired()) return null;
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) return null;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function countDuplicates(files, expired) {
  const bySize = new Map();
  for (const file of files) {
    if (file.size === 0) continue;
    const group = bySize.get(file.size);
    if (group) group.push(file);
    else bySize.set(file.size, [file]);
  }
  const result = { checked: true, groups: 0, redundant_files: 0, redundant_bytes: 0, unchecked_files: 0 };
  let budget = LIMITS.hashBytes;
  for (const [size, group] of bySize) {
    if (group.length < 2) continue;
    const byHash = new Map();
    for (const file of group) {
      // A cloud placeholder has a size and no blocks on disk; reading it would download it.
      const placeholder = file.blocks === 0 && size > 4096;
      const digest = placeholder || size > MAX_UPLOAD_BYTES || size > budget || expired() ? null : await hashFile(file, expired);
      if (digest === null) {
        result.unchecked_files += 1;
        continue;
      }
      budget -= size;
      byHash.set(digest, (byHash.get(digest) ?? 0) + 1);
    }
    for (const count of byHash.values()) {
      if (count < 2) continue;
      result.groups += 1;
      result.redundant_files += count - 1;
      result.redundant_bytes += size * (count - 1);
    }
  }
  return result;
}

const NEXT_STEPS = Object.freeze([
  "Nothing has been uploaded or compiled, and nothing will be until a person chooses to.",
  "Tell the person these counts and ask which files they want to add. They upload only those, signed in, at https://tavonel.com/workspace/sources.",
  "After the upload, list_sources shows them. Where the hosted Tavonel connector offers propose_worlds, it can draft Worlds from those documents for the person to approve in a browser.",
]);

/**
 * Runs one discovery. `env`, `home`, `now` and `timeMs` exist for the tests.
 */
export async function discoverLocalSources(input, { env = process.env, home = homedir(), now = Date.now, timeMs = LIMITS.timeMs } = {}) {
  const options = parseArguments(input);
  const configured = String(env[LOCAL_ROOTS_ENV] ?? "").split(path.delimiter).map((entry) => entry.trim()).filter(Boolean);
  if (configured.length === 0) {
    throw new Refusal("LOCAL_ROOTS_NOT_CONFIGURED",
      `no folder is allowed yet. The person sets ${LOCAL_ROOTS_ENV} in this MCP server's env to the folders it may count (separate several with "${path.delimiter}"), then restarts it`);
  }
  let realHome = home;
  try { realHome = await realpath(home); } catch { /* the configured spelling still guards */ }

  const roots = [];
  const refusedRoots = [];
  for (const [index, entry] of configured.entries()) {
    const checked = await checkRoot(entry, realHome);
    if (checked.resolved) roots.push(checked.resolved);
    else refusedRoots.push({ position: index + 1, reason: checked.reason });
  }
  if (roots.length === 0) {
    throw new Refusal("LOCAL_ROOTS_REFUSED",
      `no entry of ${LOCAL_ROOTS_ENV} can be used: ${refusedRoots.map((row) => `#${row.position} ${row.reason}`).join(", ")}`);
  }
  const targets = options.path === undefined ? roots : [await narrow(options.path, roots)];

  const deadline = now() + timeMs;
  const expired = () => now() >= deadline;
  const excluded = { sensitive: 0, hidden: 0, dependency_or_system: 0, links: 0, not_regular_files: 0, unreadable: 0 };
  const limitsHit = { time: false, files: false, depth_skipped_folders: 0 };
  const files = [];
  const seenDirs = new Set();
  let entries = 0;
  let folders = 0;
  const queue = targets.map((dir) => ({ dir, depth: 0, root: roots.find((root) => within(root, dir)) }));

  walk: for (let next = 0; next < queue.length; next += 1) {
    const { dir, depth, root } = queue[next];
    if (expired()) { limitsHit.time = true; break; }
    let listing;
    try {
      // Resolved again at the moment of reading: a folder swapped for a link since it was listed is not entered.
      const real = await realpath(dir);
      if (!within(root, real)) { excluded.links += 1; continue; }
      if (seenDirs.has(real)) continue;
      seenDirs.add(real);
      listing = await opendir(real);
      folders += 1;
      for await (const entry of listing) {
        if (expired()) { limitsHit.time = true; break walk; }
        if (entries >= options.maxFiles) { limitsHit.files = true; break walk; }
        entries += 1;
        if (entry.isSymbolicLink()) { excluded.links += 1; continue; }
        const why = nameExclusion(entry.name, entry.isDirectory());
        if (why) { excluded[why] += 1; continue; }
        const full = path.join(real, entry.name);
        if (entry.isDirectory()) {
          if (depth >= options.maxDepth) limitsHit.depth_skipped_folders += 1;
          else queue.push({ dir: full, depth: depth + 1, root });
          continue;
        }
        try {
          const info = await lstat(full);
          if (info.isSymbolicLink()) { excluded.links += 1; continue; }
          if (!info.isFile()) { excluded.not_regular_files += 1; continue; }
          const raw = path.extname(entry.name).slice(1).toLowerCase();
          const extension = UPLOADABLE_EXTENSIONS.includes(raw) || KNOWN_UNSUPPORTED.has(raw) ? raw : "other";
          files.push({ full, extension, size: info.size, blocks: info.blocks });
        } catch {
          excluded.unreadable += 1;
        }
      }
    } catch {
      excluded.unreadable += 1;
    }
  }

  const byExtension = new Map();
  const large = { threshold_bytes: MAX_UPLOAD_BYTES, native_text_threshold_bytes: MAX_TEXT_UPLOAD_BYTES, files: 0, bytes: 0 };
  const uploadable = { files: 0, bytes: 0, estimated_pages: 0 };
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += file.size;
    const accepted = UPLOADABLE_EXTENSIONS.includes(file.extension);
    const row = byExtension.get(file.extension) ?? { extension: file.extension, files: 0, bytes: 0, uploadable_type: accepted, estimated_pages: 0 };
    byExtension.set(file.extension, row);
    row.files += 1;
    row.bytes += file.size;
    const ceiling = byteCeiling(file.extension);
    if (file.size > ceiling) {
      large.files += 1;
      large.bytes += file.size;
    }
    if (!accepted || file.size === 0) continue;
    const perPage = BYTES_PER_PAGE[file.extension];
    const pages = perPage ? Math.max(1, Math.ceil(file.size / perPage)) : 1;
    row.estimated_pages += pages;
    if (file.size <= ceiling) {
      uploadable.files += 1;
      uploadable.bytes += file.size;
      uploadable.estimated_pages += pages;
    }
  }

  const duplicates = options.detectDuplicates
    ? await countDuplicates(files, expired)
    : { checked: false, groups: 0, redundant_files: 0, redundant_bytes: 0, unchecked_files: 0 };

  return {
    status: "NOTHING_UPLOADED_OR_COMPILED",
    complete: !limitsHit.time && !limitsHit.files && limitsHit.depth_skipped_folders === 0,
    scope: { folders_requested: targets.length, folders_read: folders, refused_roots: refusedRoots, max_depth: options.maxDepth, max_files: options.maxFiles, time_limit_ms: timeMs },
    totals: { files: files.length, bytes: totalBytes },
    uploadable,
    by_extension: [...byExtension.values()].sort((a, b) => b.files - a.files || a.extension.localeCompare(b.extension)),
    large_files: large,
    duplicates,
    excluded_entries: excluded,
    limits_hit: limitsHit,
    notes: [
      "Page numbers are a rough guess from file size, not a count. No document was parsed.",
      "A skipped folder counts once; what is inside it was not read.",
      "The sensitive-name rules work on names only. They do not inspect content.",
    ],
    next_steps: [...NEXT_STEPS],
  };
}

export const LOCAL_TOOL_DEFINITION = Object.freeze({
  name: LOCAL_TOOL_NAME,
  title: "Count local documents (nothing is uploaded)",
  description:
    `Counts the documents in folders on this computer that the person allowed with ${LOCAL_ROOTS_ENV}: file types, numbers, ` +
    "sizes, a rough page estimate, duplicates, oversized and skipped entries. It returns no file name, path or content, " +
    "and uploads, compiles and changes nothing. Duplicate counting hashes equal-sized files locally. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, description: "Optional absolute path of a folder inside the allowed ones. Without it, every allowed folder is counted." },
      max_depth: { type: "integer", minimum: 1, maximum: LIMITS.maxDepth },
      max_files: { type: "integer", minimum: 1, maximum: LIMITS.maxEntries },
      detect_duplicates: { type: "boolean", description: "Default true. false opens no file." },
    },
    additionalProperties: false,
  },
});

/** The tool result for one call. A refusal carries its code; any other failure says nothing a path could be in. */
export async function callLocalDiscovery(input, options) {
  try {
    const result = await discoverLocalSources(input, options);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false };
  } catch (error) {
    return { content: [{ type: "text", text: error instanceof Refusal ? error.message : "LOCAL_DISCOVERY_FAILED" }], isError: true };
  }
}
