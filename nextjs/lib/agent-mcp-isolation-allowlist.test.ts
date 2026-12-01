import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOT_READ_ONLY_MCP_FILES, main, readOnlyMcpViolations } from "../scripts/agent-mcp-isolation.mjs";

/*
  W35-03b lock extension L10 (accepted by the integration owner 2026-12-01 under the condition "exact path + hash"): the two discovery
  documents of the separate Workflow Control MCP live below the protected app/.well-known/ directory. They are allowed by exact path AND
  by the sha256 of their committed content; nothing else changes: no wildcard, no directory, no sibling, no nested path, and a changed
  byte in an allowed file is flagged again until the hash in the script is updated in a reviewed change.
*/
type Entry = { path: string; sha256: string };
const ENTRIES = NOT_READ_ONLY_MCP_FILES as Entry[];
const REPO = resolve(import.meta.dirname, "..", "..");
const [AS, PRM] = ENTRIES as [Entry, Entry];
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const lf = (path: string) => readFileSync(resolve(REPO, path), "utf8").replaceAll("\r\n", "\n");
const hashes: Record<string, string> = Object.fromEntries(ENTRIES.map((entry) => [entry.path, entry.sha256]));
const asHashOf = (map: Record<string, string>) => (path: string) => map[path] ?? null;

describe("the allow-list is exactly two files, by path and by hash", () => {
  it("names exactly the two workflow discovery routes, as files (no wildcard, no directory), with a sha256 each", () => {
    expect(ENTRIES.map((entry) => entry.path)).toEqual([
      "nextjs/app/.well-known/oauth-authorization-server/api/mcp-workflow/route.ts",
      "nextjs/app/.well-known/oauth-protected-resource/api/mcp-workflow/route.ts",
    ]);
    for (const entry of ENTRIES) {
      expect(entry.path).not.toMatch(/[*?[\]{}]|\/$/);
      expect(entry.path.endsWith("/route.ts")).toBe(true);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("the pinned hashes are the hashes of the files in this tree (line endings normalised, as git stores them)", () => {
    for (const entry of ENTRIES) expect(sha(lf(entry.path)), entry.path).toBe(entry.sha256);
  });

  it("the allowed files import only the workflow issuer module (they change nothing of the read-only MCP)", () => {
    for (const entry of ENTRIES) {
      const imports = [...lf(entry.path).matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
      expect(imports, entry.path).toEqual(["@/lib/workflow-mcp-issuer"]);
    }
  });
});

describe("readOnlyMcpViolations with the allow-list", () => {
  it("lets the two files through when their hash matches", () => {
    expect(readOnlyMcpViolations([AS.path, PRM.path], asHashOf(hashes))).toEqual([]);
  });

  it("flags them when no hash can be shown (no hash function, a missing blob)", () => {
    expect(readOnlyMcpViolations([AS.path, PRM.path])).toEqual([AS.path, PRM.path]);
    expect(readOnlyMcpViolations([AS.path], () => null)).toEqual([AS.path]);
  });

  it("flags an allowed path whose content changed by one byte, or whose hash is another file's", () => {
    expect(readOnlyMcpViolations([AS.path], () => sha("changed"))).toEqual([AS.path]);
    expect(readOnlyMcpViolations([AS.path, PRM.path], asHashOf({ [AS.path]: PRM.sha256, [PRM.path]: AS.sha256 }))).toEqual([AS.path, PRM.path]);
  });

  it.each([
    `${dirname(AS.path)}/x/route.ts`,
    `${dirname(AS.path)}/page.tsx`,
    `${dirname(AS.path)}/route.tsx`,
    `${AS.path}.bak`,
    `${dirname(dirname(AS.path))}/mcp-workflow-x/route.ts`,
    "nextjs/app/.well-known/oauth-authorization-server/api/mcp-workflow/../../route.ts",
    "nextjs/app/.well-known/oauth-authorization-server/route.ts",
    "nextjs/app/.well-known/oauth-protected-resource/route.ts",
    "nextjs/app/.well-known/oauth-protected-resource/[[...resource]]/route.ts",
    "nextjs/app/.well-known/oauth-protected-resource/api/mcp/route.ts",
    "nextjs/app/.well-known/oauth-protected-resource/api/mcp-workflow/extra/route.ts",
    "nextjs/app/.well-known/openai-apps-challenge/route.ts",
    "nextjs/lib/remote-mcp.ts",
    "nextjs/app/api/mcp/route.ts",
  ])("keeps flagging %s even when a matching hash is offered for it", (path) => {
    expect(readOnlyMcpViolations([path], () => PRM.sha256)).toEqual([path]);
    expect(readOnlyMcpViolations([path], () => AS.sha256)).toEqual([path]);
  });

  it("normalises the spelling of an allowed path (backslashes, ./) but not into another path", () => {
    expect(readOnlyMcpViolations([`./${AS.path.replaceAll("/", "\\")}`], asHashOf(hashes))).toEqual([]);
  });
});

describe("main() against a real git history", () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString();
  const put = (path: string, content: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); };
  const commit = (message: string) => { git("add", "-A"); git("commit", "-q", "-m", message); };
  const run = () => {
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => { out.push(String(chunk)); return true; };
    try { return { code: main(["main"], { cwd: repo }), out: out.join("").split("\n").filter(Boolean) }; } finally { process.stdout.write = write; }
  };
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "iso-gate-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.test"); git("config", "user.name", "t"); git("config", "core.autocrlf", "false");
    put("README.md", "base");
    put(PRM.path, lf(PRM.path)); // already in the base: a later deletion of it is a diff entry with no blob to hash
    commit("base");
    git("checkout", "-q", "-b", "work");
  });
  afterAll(() => { rmSync(repo, { recursive: true, force: true }); });

  it("passes a branch whose only protected-path changes are the two files with their pinned content", () => {
    put(AS.path, lf(AS.path));
    commit("the two files");
    expect(run()).toEqual({ code: 0, out: [] });
  });

  it("fails a nested path under the same directory and names only it", () => {
    put(`${dirname(AS.path)}/extra/route.ts`, "export {};\n");
    commit("a nested file");
    expect(run()).toEqual({ code: 1, out: [`${dirname(AS.path)}/extra/route.ts`] });
    git("rm", "-q", "-r", `${dirname(AS.path)}/extra`); commit("remove it");
    expect(run().code).toBe(0);
  });

  it("fails an allowed path after its content changes, and passes again only with the pinned content", () => {
    put(AS.path, `${lf(AS.path)}// one more line\n`);
    commit("change an allowed file");
    expect(run()).toEqual({ code: 1, out: [AS.path] });
    put(AS.path, lf(AS.path));
    commit("restore");
    expect(run().code).toBe(0);
  });

  it("fails a read-only MCP file as before", () => {
    put("nextjs/lib/remote-mcp.ts", "// touched\n");
    commit("read-only mcp");
    expect(run()).toEqual({ code: 1, out: ["nextjs/lib/remote-mcp.ts"] });
  });

  it("fails an allowed path that is deleted (there is no blob to hash)", () => {
    git("rm", "-q", "-f", "nextjs/lib/remote-mcp.ts"); git("rm", "-q", PRM.path); commit("delete one allowed file");
    expect(run()).toEqual({ code: 1, out: [PRM.path] });
  });
});
