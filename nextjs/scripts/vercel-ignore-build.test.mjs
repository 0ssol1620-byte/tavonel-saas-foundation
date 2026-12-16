import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PROJECT_IGNORE_COMMAND, decide } from "./vercel-ignore-build.mjs";

const app = ["nextjs/app/page.tsx"];

test("a commit that leaves nextjs/ untouched skips in every environment", () => {
  const rootOnly = ["docs/a.md", "README.md", "scripts/tool.py"];
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, rootOnly).build, false);
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, []).build, false);
  assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x" }, rootOnly).build, false);
  assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y [preview]" }, rootOnly).build, false);
  // A lookalike directory is not the built root.
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, ["nextjsx/app/page.tsx"]).build, false);
});

test("an unreadable diff builds production rather than guessing", () => {
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, null).build, true);
  // A preview still needs the opt-in, so an unreadable diff never turns into a preview build either.
  assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x" }, null).build, false);
  assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y [preview]" }, null).build, true);
});

test("production builds when nextjs/ changed", () => {
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, app).build, true);
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, [...app, "docs/a.md"]).build, true);
});

test("previews build only on the [preview] opt-in in the subject line", () => {
  for (const ref of ["duo/dark-20261216", "codex/x", "dependabot/npm_and_yarn/x", "agent/launch-qa-overflow"]) {
    assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: ref }, app).build, false, ref);
    assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: ref, VERCEL_GIT_COMMIT_MESSAGE: "fix: y [Preview]" }, app).build, true, ref);
    assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: ref, VERCEL_GIT_COMMIT_MESSAGE: "fix: y\n\nBody explains the [preview] token." }, app).build, false, ref);
  }
  // A custom environment reports preview; it is not production.
  assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_TARGET_ENV: "staging", VERCEL_GIT_COMMIT_REF: "staging" }, app).build, false);
});

/*
 * The exit code is the contract Vercel reads, so it is checked against real Git history rather than a
 * stubbed diff: exit 0 skips, 1 builds. Vercel clones with --depth=10, so HEAD^ exists for ordinary
 * commits; a repo whose HEAD has no parent stands in for the clone that cannot see it.
 */
const SCRIPT = fileURLToPath(new URL("./vercel-ignore-build.mjs", import.meta.url));
const git = (cwd, ...args) => execFileSync("git",
  ["-c", "user.name=tavonel", "-c", "user.email=dev@tavonel.com", "-c", "commit.gpgsign=false", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function repository(commits) {
  const dir = mkdtempSync(join(tmpdir(), "vercel-ignore-build-"));
  git(dir, "init", "-q");
  for (const [files, message] of commits) {
    for (const [path, body] of Object.entries(files)) {
      const full = join(dir, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", message);
  }
  return dir;
}

function run(cwd, env) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8",
  });
  assert.equal(result.error, undefined);
  return result.status;
}

test("exit codes: a root-only commit skips builds in both environments", () => {
  const dir = repository([
    [{ "nextjs/app/page.tsx": "one", "README.md": "a" }, "init"],
    [{ "scripts/tool.py": "print(1)" }, "root tooling only"],
  ]);
  try {
    assert.equal(run(dir, { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }), 0, "production, no nextjs change");
    assert.equal(run(dir, { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y [preview]" }), 0, "preview, opt-in but no nextjs change");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exit codes: a nextjs/ change builds production and an opted-in preview", () => {
  const dir = repository([
    [{ "nextjs/app/page.tsx": "one" }, "init"],
    [{ "nextjs/app/page.tsx": "two" }, "app change"],
  ]);
  try {
    assert.equal(run(dir, { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }), 1, "production, nextjs change");
    assert.equal(run(dir, { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y [preview]" }), 1, "preview opt-in, nextjs change");
    assert.equal(run(dir, { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x" }), 0, "preview without opt-in");
    assert.equal(run(dir, { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y\n\nBody mentions [preview]." }), 0, "body token is not opt-in");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exit codes: an unreadable HEAD^ builds under production and skips a preview", () => {
  const dir = repository([[{ "nextjs/app/page.tsx": "one" }, "init"]]);
  try {
    assert.equal(run(dir, { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }), 1, "no HEAD^, production");
    assert.equal(run(dir, { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x" }), 0, "no HEAD^, preview");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the prepared project-level command matches decide()'s environment rules and never skips more", t => {
  assert.ok(PROJECT_IGNORE_COMMAND.length <= 256, "Vercel limits the Ignored Build Step command to 256 characters");
  if (spawnSync("sh", ["-c", "exit 0"]).error) return t.skip("no POSIX sh on this host");
  const runSh = env => spawnSync("sh", ["-c", PROJECT_IGNORE_COMMAND], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" }).status;
  const cases = [
    { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" },
    { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "codex/x" },
    { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", VERCEL_GIT_COMMIT_MESSAGE: "fix: y [preview]" },
    { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y [Preview]" },
    { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y\n\nBody explains the [preview] token." },
    { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x" },
    { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "dependabot/npm_and_yarn/x", VERCEL_GIT_COMMIT_MESSAGE: "Bump x from 1 to 2\n\nBody" },
    { VERCEL_GIT_COMMIT_REF: "duo/x" },
    { VERCEL_ENV: "preview" },
  ];
  for (const env of cases) {
    assert.equal(runSh(env), decide(env, app).build ? 1 : 0, JSON.stringify(env));
  }
});
