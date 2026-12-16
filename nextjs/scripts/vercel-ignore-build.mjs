import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/*
 * Vercel "Ignored Build Step" (vercel.json ignoreCommand): exit 0 skips the build, exit 1 builds.
 *
 * The project serves only the Next.js app in nextjs/ (Root Directory), and everything a build reads
 * sits under it: the install uses nextjs/pnpm-lock.yaml, the tsconfig maps only nextjs, and no
 * workspace package is linked. A commit that leaves nextjs/ untouched therefore cannot change what is
 * served, so it is skipped in every environment, production included, instead of paying a full
 * prebuild (typecheck, lint, the unit suite) and next build to publish a tree that did not move.
 *
 * Everything else follows the environment. Production always builds. A preview builds only on
 * explicit opt-in with "[preview]" in the commit subject line; a body that merely mentions the token
 * does not opt in. No GitHub workflow consumes a Preview URL — the CI run beside the deployment
 * covers the same checks — so a preview nobody asked for is build minutes spent for nothing.
 *
 * Any uncertainty (missing metadata, unreadable diff) builds, so this can only remove builds that are
 * known to be redundant. Revert by deleting ignoreCommand from vercel.json.
 */
const BUILT_ROOT = /^nextjs\//;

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
  if (changedFiles !== null && !changedFiles.some(file => BUILT_ROOT.test(file))) {
    return { build: false, reason: "no change under nextjs/" };
  }
  if (env.VERCEL_ENV === "production") return { build: true, reason: "production" };
  if (/\[preview\]/i.test((env.VERCEL_GIT_COMMIT_MESSAGE ?? "").split("\n", 1)[0])) return { build: true, reason: "explicit [preview] opt-in" };
  return { build: false, reason: "preview without [preview] opt-in" };
}

function changedFilesOfHead() {
  try {
    const out = execFileSync("git", ["diff", "--name-only", "HEAD^", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").map(line => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { build, reason } = decide(process.env, changedFilesOfHead());
  console.log(`vercel-ignore-build: ${build ? "BUILD" : "SKIP"} (${reason})`);
  process.exit(build ? 1 : 0);
}
