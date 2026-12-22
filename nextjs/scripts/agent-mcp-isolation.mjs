#!/usr/bin/env node
/*
  The read-only MCP tripwire for agent-proposal work (workorders/agent-native.md §12 WO-AN-1, I-18).

    node scripts/agent-mcp-isolation.mjs <base-ref>

  Lists the files this branch changed since its merge-base with <base-ref> and fails when any of
  them is part of the read-only MCP. It judges this PR's own diff, never an absolute freeze: another
  work order may edit app/api/mcp legitimately, and its own PR is not judged by this script.
  Renames are listed as a delete and an add (--no-renames), so moving a read-MCP file away counts.

  Prints nothing and exits 0 when clean; prints each violating path and exits 1; exits 2 when git
  cannot answer (no silent pass).
*/
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Exact files of the read-only MCP. */
export const READ_ONLY_MCP_FILES = [
  "nextjs/public/developer/tavonel-mcp.mjs",
  "nextjs/lib/remote-mcp.ts",
  "nextjs/lib/remote-mcp-dispatch.ts",
  "nextjs/lib/remote-mcp-facade.ts",
  "nextjs/components/workspace/connect-ai-panel.tsx",
];
/** Directories of the read-only MCP: every file below them. */
export const READ_ONLY_MCP_DIRECTORIES = ["nextjs/app/api/mcp/", "nextjs/app/.well-known/", "nextjs/app/oauth/"];

/**
 * Files below a protected directory that are NOT the read-only MCP, allowed by EXACT path AND by the sha256 of their content in the
 * commit under test (accepted by the integration owner 2026-12-01 under the condition "exact path + hash"; W35-03b lock extension L10).
 * No wildcard, no directory: a sibling or nested path, a renamed copy, or a changed byte in an allowed file is flagged again until the
 * owner updates the hash here, in a reviewed change. They are the RFC 8414 / RFC 9728 discovery documents of the separate Workflow
 * Control MCP; they import only lib/workflow-mcp-issuer and change no byte of the read-only MCP.
 */
export const NOT_READ_ONLY_MCP_FILES = [
  { path: "nextjs/app/.well-known/oauth-authorization-server/api/mcp-workflow/route.ts", sha256: "9f5bc65b0802a2964a875d80ddc46badffcefb9db7e945680470f2163b40c9c8" },
  { path: "nextjs/app/.well-known/oauth-protected-resource/api/mcp-workflow/route.ts", sha256: "9fff1e35d748962ad661aca0dada6b262b81415717f30bc3e9589e89429b7305" },
];

/**
 * The paths among `paths` (repository-relative, either slash) that belong to the read-only MCP. `hashOf(path)` returns the sha256 (hex) of
 * that path's content in the commit under test, or null; without it no exception exists (fail closed).
 * @param {string[]} paths
 * @param {(path: string) => string | null} [hashOf]
 * @returns {string[]}
 */
export function readOnlyMcpViolations(paths, hashOf = () => null) {
  return paths
    .map((path) => path.trim().replaceAll("\\", "/").replace(/^\.\//, ""))
    .filter((path) => READ_ONLY_MCP_FILES.includes(path) || READ_ONLY_MCP_DIRECTORIES.some((dir) => path.startsWith(dir)))
    .filter((path) => {
      const allowed = NOT_READ_ONLY_MCP_FILES.find((entry) => entry.path === path);
      return !(allowed && hashOf(path) === allowed.sha256);
    });
}

function git(args, cwd) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
}

/** sha256 of a file's bytes as committed at HEAD (the blob: a checkout's line-ending settings do not change it), or null when it is not there. */
function committedHash(path, cwd) {
  try {
    const blob = execFileSync("git", ["show", `HEAD:${path}`], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024, ...(cwd ? { cwd } : {}) });
    return createHash("sha256").update(blob).digest("hex");
  } catch {
    return null;
  }
}

export function main(argv = process.argv.slice(2), options = {}) {
  const [base] = argv;
  if (!base || argv.length !== 1) {
    process.stderr.write("usage: node scripts/agent-mcp-isolation.mjs <base-ref>\n");
    return 2;
  }
  let changed;
  try {
    const mergeBase = git(["merge-base", "HEAD", base], options.cwd).trim();
    changed = git(["-c", "core.quotepath=off", "diff", "--no-renames", "--name-only", `${mergeBase}...HEAD`], options.cwd).split("\n").filter(Boolean);
  } catch (error) {
    process.stderr.write(`agent-mcp-isolation: git could not list the diff against ${base}: ${String(error.stderr ?? error.message).trim()}\n`);
    return 2;
  }
  const violations = readOnlyMcpViolations(changed, (path) => committedHash(path, options.cwd));
  for (const path of violations) process.stdout.write(`${path}\n`);
  return violations.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
