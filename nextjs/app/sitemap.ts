import { spawnSync } from "node:child_process";

import type { MetadataRoute } from "next";
import { ANSWER_PATHS } from "@/lib/answer-paths";
import { DOCS_SECTIONS } from "@/lib/docs-content";
import { SITEMAP_SOURCE_DATES } from "@/lib/sitemap-dates";
import { V34_LIVE_PATHS, v34RouteByPath } from "@/lib/v34/routes";
/*
  `/reproducibility` is deliberately absent.

  Its independent-replay section has nothing in it until an external bundle exists, and a page
  whose substance is "not yet" is not a page a search engine should be led to. It stays
  reachable from Resources and carries `noindex` until it has a run to describe.

  It is also the one URL `llms.txt` advertises that this file does not, which an audit read as
  drift and proposed to close by adding the route here. That would be the wrong half to move: a
  sitemap entry is a request to index, and the page answers `robots: { index: false }`, so the
  two would contradict each other in the same crawl. `llms.txt` is a reading map and says in its
  own header that it requests no preferential indexing, so a noindex page belongs in it. The
  coverage guard in `lib/seo-surface.test.ts` reads each page's own metadata and allows an
  llms-only URL exactly when that page declares itself noindex -- so the next page added to
  `llms.txt` and forgotten here fails the suite, and this one does not.
*/
/*
  A sitemap entry is a request to index, so this array holds approved pages and nothing else.

  There is no publication flag in the content layer and this campaign does not add one: a page
  that is not approved carries `robots: { index: false }` in its own metadata and is absent from
  the list below, and when it is approved both change in the same commit. That was already the
  discipline -- `/reproducibility` above is the standing example -- and it is now checked in both
  directions. `lib/seo-surface.test.ts` fails when a path listed here resolves to a page that
  declares itself noindex, which is the state a draft `/cookbooks/[slug]` is in: adding a draft
  to this array can no longer half-publish it, it breaks the suite instead.

  No `/ko` URL is here. Founder decision 2026-11-09 (global-only presentation): every /ko URL
  answers 308 with its English page, and a sitemap entry that redirects asks a crawler to spend
  the visit twice.

  `/api` stays, conditionally, and the condition is named so nobody has to guess it. It is a 308
  to `/docs` today, and a sitemap entry that redirects is a crawl asking to be spent twice -- the
  audit was right about the state. It is kept rather than dropped because the same release turns
  that route into the rendered API reference (devx lane, G3-004/G3-008), which is the one thing
  that makes the entry correct. **If that page does not ship, this line comes out** -- and taking
  it out means taking `/api` out of `public/llms.txt` in the same commit, because the guard in
  `lib/seo-surface.test.ts` allows an llms-only URL only when the page declares itself noindex,
  and a redirect declares nothing.
*/
/*
  BQ-112 / D11: `/arena` is not here. The page publishes no comparison yet and answers
  `robots: { index: false }`, which is the same discipline `/reproducibility` above describes --
  the sitemap entry and the page's own metadata move together, in one commit. `public/llms.txt`
  keeps it, because a reading map is not a request to index and `lib/seo-surface.test.ts` allows
  an llms-only URL exactly where the page declares itself noindex.
*/
/*
  V34 (D33 §3.6). The retained routes below are the legacy list minus the nine that now answer 308
  (/product and its three children, /how-it-works, /knowledge-compiler, /integrations, /resources;
  a sitemap entry that redirects asks a crawler to spend the visit twice). The V34 routes come from
  the typed registry: a route is here exactly when its `release` is "live", so flipping one value
  moves it in the sitemap, llms.txt, the nav and the analytics set together.
*/
const RETAINED_ROUTES = ["", "/api", "/benchmarks", "/changelog", "/contact", "/cookbooks", "/demo", "/developers", "/docs", "/enterprise", "/evidence", "/explore", "/guide", "/pricing", "/privacy", "/refunds", "/research", "/research/program", "/security", "/solutions", "/solutions/ai-ready-knowledge", "/solutions/document-intelligence", "/solutions/knowledge-graph", "/solutions/source-grounded-assistants", "/solutions/knowledge-operations", "/sources", "/status", "/subprocessors", "/terms", "/tools/pdf-rotation-checker", "/trust"];
/* Answer pages (s56): static pages of their own, listed apart from the retained routes. */
const ANSWER_ROUTES: readonly string[] = Object.values(ANSWER_PATHS);
/* Sources next.config.mjs answers with a 301 (s56 PR-G): a sitemap entry that redirects is a wasted visit. */
const REDIRECTED: ReadonlySet<string> = new Set(["/billing", "/docs/changelog", "/methods", "/studio"]);
const ROUTES = [...new Set([...RETAINED_ROUTES, ...V34_LIVE_PATHS.map((path) => (path === "/" ? "" : path))])].filter((path) => !REDIRECTED.has(path));
/*
  The documentation sections come from the documentation rather than being listed again here.

  A hand-copied list would go stale the first time a section is added, and the failure is
  invisible: the page exists, works, and is simply never offered to a crawler.
*/
const DOCS_ROUTES = DOCS_SECTIONS.map((section) => `/docs/${section.slug}`).filter((path) => !REDIRECTED.has(path));

/*
  The Atom feed (`/changelog/feed.xml`) is deliberately NOT here. A sitemap lists indexable HTML
  pages; an XML feed is a different resource type, and a technical audit flagged it as a non-page
  entry. It stays discoverable the way feeds are: `/changelog` links it with
  `<link rel="alternate" type="application/atom+xml">`, and `public/llms.txt` names it.
*/

/*
  Conversion pass 2026-11-09 (funnel audit SEO item): /reproducibility is indexable now and /explore links
  to it. Its own list rather than an edit to `ROUTES`, whose one line PR #211 rewrites.
*/
const PROOF_ROUTES = ["/reproducibility"];

/* Free browser-only tools (s56). Left out of the analytics set, so no tag runs beside what is typed there. */
const TOOL_ROUTES = ["/tools/citation-checker"];

/*
  G2-046 -- `lastmod`, from the commit that last changed the page rather than from the clock.

  Every entry carried `changefreq` and `priority` and no `lastmod`. Google ignores the first two
  outright and reads the third, so the sitemap was sending the two fields nobody consumes and
  withholding the one they do.

  A build-time constant was the other option the brief allowed and it is the worse one: it makes
  all 58 entries claim the same modification date on every deploy, which is the shape a crawler
  learns to ignore. The commit date of the file that renders the route is a fact, it is different
  per route, and it moves only when the page actually changes.

  Two honest limits, neither of them hidden:

  - **It is the route file's date, not the page's.** A page whose copy lives in a module it
    imports -- every `/docs/<section>`, which renders from `lib/docs-content.ts` -- is dated by
    the file that actually carries its words, which is why the map below names that module. A page
    whose CSS or shared component changed and whose own file did not keeps the older date. That is
    the correct direction to be wrong in: `lastmod` overstated is a crawl budget spent on nothing.
  - **A shallow clone has no git dates.** Vercel builds from a shallow clone, where `git log` dates
    every untouched file with the boundary commit. That is a date that looks real and is not, so git
    dates are only trusted from a full clone. The fallback is neither silence nor the build clock:
    it is `lib/sitemap-dates.ts`, a committed manifest of the same per-file commit dates, generated
    from a full clone by `scripts/generate-sitemap-dates.mjs`. A manifest that lags a page change
    understates that route's date until the next regeneration -- the correct direction to be wrong
    in, per the limit above. `lib/seo-surface.test.ts` asserts every entry is dated in any clone,
    the assertion whose absence let production emit no `lastmod` at all while this code looked done.
*/
const ANSWER_COPY = "lib/answer-pages.ts";
const ROUTE_SOURCE = (path: string): string => {
  if (path.startsWith("/docs/")) return "lib/docs-content.ts";
  // The five solution URLs are one `[slug]` route with the records inside it, so the file that
  // changes when a solution's copy changes is that one.
  if (path.startsWith("/solutions/") && !ANSWER_ROUTES.includes(path)) return "app/solutions/[slug]/page.tsx";
  return `app${path}/page.tsx`;
};

/*
  One `git log`, not one per route.

  `git log -1 -- <file>` per entry is the obvious spelling and it costs ~190ms per call on
  Windows, which is seven seconds for 38 files -- at every build and inside every vitest file that
  imports this module, two of which then blow the 5s default timeout. One traversal with
  `--name-only` answers for the whole tree in one process: walk the log newest-first and the first
  time a path appears is the last commit that touched it.
*/
/*
  `process.cwd()`, not `import.meta.dirname`: this module is bundled for the sitemap route and
  `import.meta.dirname` is undefined there, which fails the build at page-data collection rather
  than at runtime. Both `next build` and vitest run from the package root, and `git` only needs a
  directory inside the repository -- `--show-prefix` below works out where that is.
*/
const packageRoot = process.cwd();

function gitOutput(args: string[]): string {
  const result = spawnSync("git", args, { cwd: packageRoot, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : "";
}

const noDates = () => ({ lastCommitDate: (): Date | undefined => undefined, newestCommitUnder: (): Date | undefined => undefined });

const { lastCommitDate, newestCommitUnder } = (() => {
  const dates = new Map<string, Date>();
  try {
    // Paths in `git log --name-only` are relative to the repository root, and this package is a
    // directory inside it, so the prefix is what turns `app/sitemap.ts` into the key git printed.
    const prefix = gitOutput(["rev-parse", "--show-prefix"]).trim();
    // A shallow clone's boundary commit "adds" every file it still holds, so the log would date
    // untouched pages with a commit that did not touch them. Only an explicit "false" is trusted:
    // "true", an error, or an old git that echoes the flag all mean no dates.
    if (gitOutput(["rev-parse", "--is-shallow-repository"]).trim() !== "false") return noDates();
    // \x01 cannot occur in a path, so it is an unambiguous record separator.
    let when: Date | undefined;
    for (const line of gitOutput(["log", "--format=%x01%cI", "--name-only"]).split("\n")) {
      if (line.startsWith("\x01")) {
        const parsed = new Date(line.slice(1).trim());
        when = Number.isNaN(parsed.getTime()) ? undefined : parsed;
        continue;
      }
      const path = line.trim();
      // First sighting wins: the log is newest-first, so that is the last commit to touch it.
      if (!path || !when || !path.startsWith(prefix)) continue;
      const file = path.slice(prefix.length);
      if (!dates.has(file)) dates.set(file, when);
    }
  } catch {
    // No git, no dates. An invented one is worse than a missing one.
  }
  return {
    lastCommitDate: (file: string): Date | undefined => dates.get(file),
    /** The newest commit date of any file below a directory, or undefined when none is tracked. */
    newestCommitUnder: (dir: string): Date | undefined => {
      let newest: Date | undefined;
      for (const [file, when] of dates) if (file.startsWith(dir) && (!newest || when > newest)) newest = when;
      return newest;
    },
  };
})();

const manifestDate = (file: string): Date | undefined => {
  const raw = SITEMAP_SOURCE_DATES[file];
  if (!raw) return undefined;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/**
 * A V34 route's body lives in `components/v34/routes/<key>/` as well as in its page file, so its date is
 * the newer of the two. A route with no such folder yet keeps the page file's date. Each side prefers
 * the live git date and falls back to the committed manifest, so a shallow build still emits the real
 * per-route dates instead of none.
 */
function routeDate(path: string): Date | undefined {
  const source = ROUTE_SOURCE(path);
  const route = v34RouteByPath(path === "" ? "/" : path);
  const candidates = [
    lastCommitDate(source) ?? manifestDate(source),
    // An answer page's words are in one module, not in its page file.
    ...(ANSWER_ROUTES.includes(path) ? [lastCommitDate(ANSWER_COPY) ?? manifestDate(ANSWER_COPY)] : []),
    ...(route
      ? [newestCommitUnder(`components/v34/routes/${route.key}/`) ?? manifestDate(`components/v34/routes/${route.key}/`)]
      : []),
  ].filter((value): value is Date => value !== undefined);
  return candidates.length ? new Date(Math.max(...candidates.map((value) => value.getTime()))) : undefined;
}

export default function sitemap(): MetadataRoute.Sitemap {
  const paths = [...ROUTES, ...PROOF_ROUTES, ...TOOL_ROUTES, ...ANSWER_ROUTES, ...DOCS_ROUTES];
  const dates = paths.map((path) => routeDate(path));
  // A newly added or untracked route has no Git date yet. Publishing dates for only the older
  // subset makes the sitemap look authoritative while silently omitting the newest pages, so the
  // entire build falls back to the valid no-lastmod form until every route has provenance.
  const datesComplete = dates.every((value) => value !== undefined);
  return paths.map((path, index) => {
    const lastModified = datesComplete ? dates[index] : undefined;
    return {
      url: `https://tavonel.com${path}`,
      ...(lastModified ? { lastModified } : {}),
      changeFrequency: path === "/status" ? "daily" : "monthly",
      priority: path === "" ? 1 : 0.6,
    };
  });
}
