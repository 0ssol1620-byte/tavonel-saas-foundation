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
  // A lookalike directory is not a built root, and shared/ only counts at the repository root.
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, ["nextjsx/app/page.tsx", "sharedx/a.ts", "docs/shared/a.md"]).build, false);
});

test("a change under shared/ builds production, because the bundle imports it", () => {
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, ["shared/capabilityManifest.ts"]).build, true);
  assert.equal(decide({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }, ["docs/a.md", "shared/intakeCeiling.ts"]).build, true);
  // A preview still needs the opt-in.
  assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x" }, ["shared/uskcEnums.ts"]).build, false);
  assert.equal(decide({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x", VERCEL_GIT_COMMIT_MESSAGE: "fix: y [preview]" }, ["shared/uskcEnums.ts"]).build, true);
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
      if (body === null) { rmSync(full); continue; }
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", message);
  }
  return dir;
}

const sha = (cwd, revision) => git(cwd, "rev-parse", revision).trim();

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

const PRODUCTION = { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" };
const PREVIEW = { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "duo/x" };
const PREVIEW_OPTED_IN = { ...PREVIEW, VERCEL_GIT_COMMIT_MESSAGE: "fix: y [preview]" };

test("exit codes: a shared/-only commit builds production, a docs-only commit skips production and preview", () => {
  const shared = repository([
    [{ "nextjs/app/page.tsx": "one", "shared/capabilityManifest.ts": "a", "docs/a.md": "a" }, "init"],
    [{ "shared/capabilityManifest.ts": "b" }, "shared only"],
  ]);
  const docs = repository([
    [{ "nextjs/app/page.tsx": "one", "shared/capabilityManifest.ts": "a", "docs/a.md": "a" }, "init"],
    [{ "docs/a.md": "b" }, "docs only"],
  ]);
  try {
    assert.equal(run(shared, PRODUCTION), 1, "production, shared/ change");
    assert.equal(run(shared, PREVIEW_OPTED_IN), 1, "opted-in preview, shared/ change");
    assert.equal(run(shared, PREVIEW), 0, "preview without opt-in");
    assert.equal(run(docs, PRODUCTION), 0, "production, docs only");
    assert.equal(run(docs, PREVIEW), 0, "preview, docs only");
    assert.equal(run(docs, PREVIEW_OPTED_IN), 0, "opted-in preview, docs only");
  } finally {
    rmSync(shared, { recursive: true, force: true });
    rmSync(docs, { recursive: true, force: true });
  }
});

test("exit codes: a non-ASCII file name under nextjs/ is not hidden by git's path quoting", () => {
  const dir = repository([
    [{ "nextjs/app/page.tsx": "one", "README.md": "a" }, "init"],
    [{ "nextjs/app/\uD55C\uAE00.tsx": "two" }, "korean file name"],
  ]);
  try {
    // Default core.quotePath prints this path as "nextjs/app/\355..." with the quotes, which no ^nextjs/ matches.
    assert.match(git(dir, "diff", "--name-only", "HEAD^", "HEAD"), /^"nextjs\/app\/\\\d{3}/);
    assert.equal(run(dir, PRODUCTION), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exit codes: a move out of nextjs/ builds, because the old path is a change", () => {
  const body = "export const gone = 'a file long enough for rename detection to pair the two paths';\n";
  const dir = repository([
    [{ "nextjs/lib/gone.ts": body, "README.md": "a" }, "init"],
    [{ "nextjs/lib/gone.ts": null, "docs/gone.ts": body }, "move out of nextjs"],
  ]);
  try {
    // Default rename detection lists only the new path, which is outside nextjs/.
    assert.equal(git(dir, "diff", "--name-only", "HEAD^", "HEAD").trim(), "docs/gone.ts");
    assert.equal(run(dir, PRODUCTION), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exit codes: VERCEL_GIT_PREVIOUS_SHA widens the range to every commit of a push", () => {
  const dir = repository([
    [{ "nextjs/app/page.tsx": "one", "README.md": "a" }, "init"],
    [{ "nextjs/app/page.tsx": "two" }, "app change"],
    [{ "README.md": "b" }, "docs tip"],
  ]);
  try {
    const first = sha(dir, "HEAD~2");
    const middle = sha(dir, "HEAD~1");
    assert.equal(run(dir, PRODUCTION), 0, "no previous sha: only the tip is compared");
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: first }), 1, "previous sha before the app change");
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: middle }), 0, "previous sha after the app change");
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: sha(dir, "HEAD") }), 0, "previous sha equal to HEAD (a redeploy) falls back to HEAD^");
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: "0".repeat(40) }), 1, "unresolvable previous sha builds");
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: "--output=x" }), 1, "malformed previous sha builds");
    assert.equal(run(dir, { ...PREVIEW, VERCEL_GIT_PREVIOUS_SHA: "0".repeat(40) }), 0, "an unreadable base still needs the preview opt-in");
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

/*
 * History shapes the linear repository() cannot build. A true merge commit has two parents and HEAD^ is
 * the first one, so the script reads what the merge added to the first-parent line: what the side branch
 * brought in, not what the first parent already held. A VERCEL_GIT_PREVIOUS_SHA from another lineage
 * is a commit that exists in the clone but is no ancestor of HEAD (a force-pushed branch, a sha from
 * another branch); `git diff <base> HEAD` compares two trees and needs no common ancestor.
 */
function commit(dir, files, message) {
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}

function mergeOf(sideFiles, mainFiles) {
  const dir = repository([[{ "nextjs/app/page.tsx": "one", "docs/a.md": "a", "README.md": "a" }, "init"]]);
  git(dir, "checkout", "-q", "-b", "side");
  commit(dir, sideFiles, "side");
  git(dir, "checkout", "-q", "-");
  commit(dir, mainFiles, "main");
  git(dir, "merge", "--no-ff", "-q", "-m", "merge side", "side");
  assert.equal(git(dir, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").length, 3, "HEAD is a merge commit");
  return dir;
}

test("exit codes: a merge commit is read against its first parent", () => {
  // The side branch adds only docs; main moved nextjs/ on its own commit, which the merge does not change.
  const docsMerged = mergeOf({ "docs/a.md": "b" }, { "nextjs/app/page.tsx": "two" });
  // The side branch changes nextjs/; main moved only the README.
  const appMerged = mergeOf({ "nextjs/app/page.tsx": "two" }, { "README.md": "b" });
  try {
    assert.equal(git(docsMerged, "diff", "--name-only", "HEAD^", "HEAD").trim(), "docs/a.md");
    assert.equal(run(docsMerged, PRODUCTION), 0, "merge whose first-parent diff is docs only skips");
    assert.equal(run(docsMerged, PREVIEW_OPTED_IN), 0, "opted-in preview of it skips too");
    assert.equal(git(appMerged, "diff", "--name-only", "HEAD^", "HEAD").trim(), "nextjs/app/page.tsx");
    assert.equal(run(appMerged, PRODUCTION), 1, "merge whose first-parent diff touches nextjs/ builds");
    assert.equal(run(appMerged, PREVIEW_OPTED_IN), 1);
    assert.equal(run(appMerged, PREVIEW), 0, "preview without opt-in");
  } finally {
    rmSync(docsMerged, { recursive: true, force: true });
    rmSync(appMerged, { recursive: true, force: true });
  }
});

test("exit codes: a VERCEL_GIT_PREVIOUS_SHA that is not an ancestor of HEAD is compared by tree", () => {
  // `old` is the pre-force-push tip: same root commit, a nextjs/ change HEAD no longer has.
  const dir = repository([[{ "nextjs/app/page.tsx": "one", "README.md": "a" }, "init"]]);
  git(dir, "checkout", "-q", "-b", "old");
  commit(dir, { "nextjs/app/page.tsx": "old" }, "old tip");
  const old = sha(dir, "HEAD");
  git(dir, "checkout", "-q", "-");
  commit(dir, { "README.md": "b" }, "docs tip");
  const unrelated = repository([[{ "nextjs/app/page.tsx": "elsewhere", "README.md": "z" }, "other root"]]);
  try {
    assert.throws(() => git(dir, "merge-base", "--is-ancestor", old, "HEAD"), "old is not an ancestor of HEAD");
    assert.equal(run(dir, PRODUCTION), 0, "without a previous sha only the docs tip is compared");
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: old }), 1, "force-pushed base whose tree differs under nextjs/ builds");
    assert.equal(run(dir, { ...PREVIEW_OPTED_IN, VERCEL_GIT_PREVIOUS_SHA: old }), 1);
    assert.equal(run(dir, { ...PREVIEW, VERCEL_GIT_PREVIOUS_SHA: old }), 0, "preview without opt-in");
    // A sha from a repository with no shared history is absent from this clone, so it cannot be resolved.
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: sha(unrelated, "HEAD") }), 1, "a sha this clone does not hold builds");
    // Fetched into the clone it resolves, shares no history with HEAD, and its nextjs/ tree differs: builds.
    git(dir, "fetch", "-q", unrelated, "HEAD");
    assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: sha(dir, "FETCH_HEAD") }), 1, "unrelated lineage, nextjs/ trees differ");
    // Observed, not assumed: the script compares trees, so an unrelated base whose nextjs/ tree is identical
    // to HEAD's skips. That is safe only when that base is what was last deployed; if the script later requires ancestry, this expectation is meant to flip to 1.
    const twin = repository([[{ "nextjs/app/page.tsx": "one", "README.md": "other lineage" }, "twin root"]]);
    try {
      git(dir, "fetch", "-q", twin, "HEAD");
      assert.equal(run(dir, { ...PRODUCTION, VERCEL_GIT_PREVIOUS_SHA: sha(dir, "FETCH_HEAD") }), 0, "OBSERVED, not a requirement (flip to 1 if the script starts requiring ancestry): unrelated lineage, identical nextjs/ tree");
    } finally {
      rmSync(twin, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(unrelated, { recursive: true, force: true });
  }
});
