import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/*
 * Vercel "Ignored Build Step" (vercel.json ignoreCommand): exit 0 skips the build, exit 1 builds.
 *
 * The project serves only the Next.js app in nextjs/ (Root Directory), but the bundle also imports the
 * repository-root shared/ directory (see BUILT below). A commit that touches neither cannot change what
 * is served, so it is skipped in every environment, production included, even with [preview] in the
 * subject. An empty commit therefore cannot request a preview; instead include a change under one of
 * these paths. This avoids paying a full
 * prebuild (typecheck, lint, the unit suite) and next build to publish a tree that did not move.
 *
 * Everything else follows the environment. Production builds. A preview builds only on explicit opt-in
 * with "[preview]" in the commit subject line; a body that merely mentions the token does not opt in.
 * No GitHub workflow consumes a Preview URL -- the CI run beside the deployment covers the same
 * checks -- so a preview nobody asked for is build minutes spent for nothing.
 *
 * Any uncertainty (missing metadata, unreadable diff, unresolvable base) builds, so this can only
 * remove builds that are known to be redundant. Revert by deleting ignoreCommand from vercel.json.
 */

/*
 * Paths whose change can change what is served: nextjs/ itself, plus the one directory outside it that
 * the bundle imports, shared/. Evidence, run from the repository root at the time of writing:
 *   git grep -lE "(\.\./)+shared/" -- nextjs ':!*.test.*' ':!*.spec.*'   -> 53 non-test files import shared/
 * and a scan of every relative specifier under nextjs/{app,components,lib} and the top-level config
 * files found no other target outside nextjs/. Not listed on purpose: docs/, supabase/, .github/ and
 * packages/ are read only by unit tests or operator scripts (a failing test is CI's job, not a reason
 * to rebuild), and the root pnpm-workspace.yaml/package.json/patches are not installed from (nextjs/
 * carries its own pnpm-workspace.yaml and lockfile). scripts/compiled-world/validate.mjs is
 * nextjs/scripts/compiled-world/validate.mjs, already inside nextjs/. Add a directory here the day
 * something under nextjs/{app,components,lib} imports from it.
 */
const BUILT = /^(nextjs|shared)\//;

/*
 * The project-level "Ignored Build Step", used only by a branch whose vercel.json carries no
 * ignoreCommand (a branch cut before this script, which built a READY preview). vercel.json
 * ignoreCommand overrides the project setting, so branches carrying this script keep it.
 * Self-contained POSIX sh (no repository file), because such a branch lacks this script and a
 * missing file would exit non-zero, i.e. build. It mirrors decide()'s environment rules only, so it
 * can build more than decide() but never fewer; it stays under Vercel's 256-character limit.
 * Revert: clear the setting.
 */
export const PROJECT_IGNORE_COMMAND =
  `[ "$VERCEL_ENV" = production ] && exit 1; printf '%s\\n' "$VERCEL_GIT_COMMIT_MESSAGE" | head -n 1 | grep -qi '\\[preview\\]' && exit 1; exit 0`;

export function decide(env, changedFiles) {
  if (changedFiles !== null && !changedFiles.some(file => BUILT.test(file))) {
    return { build: false, reason: "no change under nextjs/ or shared/" };
  }
  if (env.VERCEL_ENV === "production") return { build: true, reason: "production" };
  if (/\[preview\]/i.test((env.VERCEL_GIT_COMMIT_MESSAGE ?? "").split("\n", 1)[0])) return { build: true, reason: "explicit [preview] opt-in" };
  return { build: false, reason: "preview without [preview] opt-in" };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/*
 * The paths this deployment changes, from the base to HEAD; null when they cannot be read.
 * -z: NUL-separated and never quoted, so a non-ASCII name under nextjs/ still matches. --no-renames:
 * a move out of nextjs/ lists the old path as well as the new one.
 * Base: HEAD^ for a single commit (a squash merge). A push of several commits would compare only its tip
 * with the tip's parent, so when VERCEL_GIT_PREVIOUS_SHA is set the range starts there instead. [U] Vercel provides
 * that variable for some pushes only, and whether a skipped build advances it is not confirmed; a value
 * that is malformed or absent from the clone is uncertainty, so it reads as null (build) rather than
 * falling back to HEAD^, and a value equal to HEAD (a redeploy) is ignored because an empty range would skip.
 */
function changedFilesOfHead(env = process.env) {
  try {
    let base = "HEAD^";
    const previous = (env.VERCEL_GIT_PREVIOUS_SHA ?? "").trim();
    if (previous) {
      if (!/^[0-9a-f]{40}$/i.test(previous)) return null;
      const resolved = git("rev-parse", "--verify", "--quiet", `${previous}^{commit}`).trim();
      if (resolved !== git("rev-parse", "HEAD").trim()) base = resolved;
    }
    return git("diff", "--name-only", "-z", "--no-renames", base, "HEAD").split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { build, reason } = decide(process.env, changedFilesOfHead(process.env));
  console.log(`vercel-ignore-build: ${build ? "BUILD" : "SKIP"} (${reason})`);
  process.exit(build ? 1 : 0);
}
