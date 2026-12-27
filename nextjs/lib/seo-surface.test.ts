import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Metadata } from "next";
import { describe, expect, it } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import { COOKBOOKS, COOKBOOK_SLUGS } from "./cookbook-content";
import { docsSearchIndex } from "./docs-content";
import { publicPageLocation } from "./marketing-analytics";
import { alt as genericAlt } from "./og-card";
import { pageMetadata } from "./page-seo";


/*
  robots.txt, sitemap.xml and llms.txt describe the same public surface, and nothing kept them
  agreeing.

  They drifted for a whole campaign: `/benchmarks` and `/product/continuous-knowledge` were
  listed in the sitemap and Benchmarks was presented in `llms.txt` while robots.txt disallowed
  both. Every file was individually defensible and the set was a contradiction -- the site told
  a crawler where to go and then told it not to go there. The failure is silent, which is why it
  survived: each file renders, each is valid, and only reading all three together shows it.

  Two invariants, checked against the route tree rather than a second hand-written list:
  a URL this site advertises must resolve to a page, and must not be one robots.txt withholds.
*/

const appDirectory = resolve(import.meta.dirname, "../app");
const ORIGIN = "https://tavonel.com";

function findFiles(directory: string, filename: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...findFiles(path, filename));
    else if (entry === filename) found.push(path);
  }
  return found;
}

/*
  A route pattern, not a literal: `/docs/[section]` has to match `/docs/exports`, and a list of
  literal routes would have to be maintained beside the sitemap that already generates them.
*/
function segmentsOf(filePath: string, filename: string): string[] {
  return relative(appDirectory, filePath).split(sep).filter((segment) => segment && segment !== filename);
}

/*
  The parameter names come out with the pattern, so a dynamic route's own `generateMetadata` can
  be called for a concrete advertised URL instead of being skipped. That is what lets the noindex
  reader below read `/docs/exports` and a future `/cookbooks/<slug>` as the head each one renders.
*/
type RouteParam = { name: string; catchAll: boolean };

function routeMatcherOf(pagePath: string): { matcher: RegExp; params: RouteParam[] } {
  const params: RouteParam[] = [];
  const pattern = segmentsOf(pagePath, "page.tsx")
    // `[...slug]` swallows the rest of the path, `[section]` one segment, everything else is a
    // literal. Route directories are lowercase words and hyphens, so nothing here needs escaping.
    .map((segment) => {
      const dynamic = /^\[(\.\.\.)?(.+)\]$/.exec(segment);
      if (!dynamic) return segment;
      params.push({ name: dynamic[2], catchAll: dynamic[1] !== undefined });
      return dynamic[1] ? "(.+)" : "([^/]+)";
    })
    .join("/");
  return { matcher: new RegExp(`^/${pattern}$`), params };
}

/*
  Each page read once, for the two facts a file can answer: the pattern it responds to, and whether
  it is a retired-URL stub. Whether it opts itself out of search is a value in its head, not a word
  in the file, and is read further down by evaluating that head.
*/
/*
  The retired-URL stub, matched on its shape rather than on the words in it.

  `notFound()` appearing in a file proves nothing: `/docs/[section]` and `/solutions/[slug]` call it
  for an unknown slug, and `/product/continuous-knowledge` -- a live 200 page -- both mentions
  `notFound()` and quotes the retired-stub sentence in a comment explaining that it used to be one.
  A substring test called that page a 404. The whole component body is the discriminator: a stub is
  a default export that does nothing but 404.
*/
const RETIRED_STUB_BODY = /export default function \w+\(\)\s*\{\s*notFound\(\);\s*\}/;
const RETIRED_STUB_REASON = "stable 404 for retired inbound URLs";

// Static segments first, as Next resolves them: a static page answers before the `[slug]` beside it.
const pageFiles = findFiles(appDirectory, "page.tsx").sort((a, b) => Number(a.includes("[")) - Number(b.includes("[")));
const pages = pageFiles.map((path) => {
  const source = readFileSync(path, "utf8");
  const alwaysNotFound = RETIRED_STUB_BODY.test(source);
  return {
    file: path,
    route: `/${segmentsOf(path, "page.tsx").join("/")}`,
    ...routeMatcherOf(path),
    alwaysNotFound,
    // Both halves: it must actually 404 for everyone, and it must say why.
    retiredStub: alwaysNotFound && source.includes(RETIRED_STUB_REASON),
  };
});

const routeMatchers = pages.map((page) => page.matcher);
const resolvesToPage = (path: string) => path === "/" ? routeMatchers.some((m) => m.test("/")) : routeMatchers.some((m) => m.test(path));
/*
  T1-013 -- an advertised URL may be served by a route handler rather than by a page.

  `llms.txt` carries `/changelog/feed.xml`, which is a `route.ts` (the sitemap does not). Every assertion that asks
  "does this exist" has to accept one, and every assertion that reads a page's `<head>` has to
  skip one, because a feed has no head. Both directions matter, and the lazy repair for either --
  stop checking -- is how a genuinely dead URL gets in a year later.

  `handlerRoutes` is declared further down and read here at call time, which is after this module
  finishes evaluating.
*/
const isRealRoute = (path: string) => resolvesToPage(path) || handlerRoutes.includes(path);

/*
  robots.txt path semantics: a Disallow value is a prefix match on the path. None of ours use the
  `*` or `$` wildcards, so a prefix test is the whole rule -- and it is the reason `/api/` carries
  its trailing slash, which is what keeps the public `/api` marketing page crawlable.
*/
const genericRule = robots().rules;
const genericDisallow = (Array.isArray(genericRule) ? genericRule : [genericRule]).filter((rule) => rule.userAgent === "*").flatMap((rule) => (Array.isArray(rule.disallow) ? rule.disallow : rule.disallow ? [rule.disallow] : []));

/*
  robots.txt carries two kinds of rule, split here by shape rather than by a second copy of the
  token lists: an allow rule opens the public surface and withholds the private paths, a blocked
  rule allows nothing. The tests below assert the membership of each group, so a token that moves
  between them fails rather than being silently re-classified by this split.
*/
const allRules = Array.isArray(genericRule) ? genericRule : [genericRule];
const BLOCKED_RULES = allRules.filter((rule) => rule.allow === undefined);
const ALLOW_RULES = allRules.filter((rule) => rule.allow !== undefined);
const crawlerPolicy = readFileSync(resolve(import.meta.dirname, "../../docs/policy/CRAWLER_POLICY.md"), "utf8");
const disallowedFor = (path: string) => genericDisallow.filter((token) => path === token || path.startsWith(token));

/*
  The other direction of the same prefix rule: what does a Disallow line actually withhold?

  A token ending in `/` withholds a subtree, so it is answered by any page or API handler beneath
  it; a token without one names a single route. Route handlers count -- `/api/` is disallowed for
  the 76 endpoints under it, not for the `/api` marketing page, and a check that only looked at
  `page.tsx` would call the most important line in the file dead.
*/
const handlerRoutes = findFiles(appDirectory, "route.ts").map((path) => `/${segmentsOf(path, "route.ts").join("/")}`);
const allRoutes = [...pages.map((page) => page.route), ...handlerRoutes];
const withheldBy = (token: string) => allRoutes.filter((route) => route === token || route.startsWith(token.endsWith("/") ? token : `${token}/`));

const sitemapEntries = sitemap();
const sitemapPaths = sitemapEntries.map((entry) => new URL(entry.url).pathname);
/*
  The sitemap paths that are pages, which is every one of them except the feed.

  Split here rather than case-guarded at four call sites: the head reader, the noindex guard and
  the analytics-coverage guard all mean "page", and the existence guard means "URL". Naming the
  two sets apart is what keeps a future non-page entry from silently skipping the page checks.
*/
const sitemapPagePaths = sitemapPaths.filter((path) => resolvesToPage(path));
const sitemapHandlerPaths = sitemapPaths.filter((path) => !resolvesToPage(path));
const llmsPaths = [...readFileSync(resolve(import.meta.dirname, "../public/llms.txt"), "utf8").matchAll(/https:\/\/tavonel\.com(\/[^)\s]*)?/g)].map((match) => (match[1] ?? "/").replace(/\/$/, "") || "/");

/*
  Whether a page opts itself out of search is a value in its head, so it is read as one.

  This was a regex over the page source -- `/robots:\s*\{[^}]*index:\s*false/` -- which is true
  for a metadata literal and false for every other way of writing the same fact. It went blind on
  the helper added in this same campaign: `pageMetadata({ index: false })` composes the `robots`
  object inside `lib/page-seo.ts`, so the page source carries no `robots:` text at all, the reader
  answered "indexable", and the guard whose whole job is to fail on a noindex page in the sitemap
  would have passed a draft in silence. The computed spelling a per-record page needs
  (`index: record.publication === "approved"`) is not readable from source in any form.

  So the page module is imported and its head evaluated: `metadata` where it is a static export,
  `generateMetadata` called with the params of this very path where it is not. Every page.tsx in
  the tree imports under vitest, a dynamic route's head is read for the slug the sitemap actually
  advertises, and a computed `index` is read as the boolean it evaluates to. The reads happen at
  module scope rather than inside a test so that no test's timeout is a cap on how many pages the
  suite may read.
*/
type PageModule = {
  metadata?: Metadata;
  generateMetadata?: (props: { params: Promise<Record<string, string | string[]>>; searchParams: Promise<Record<string, string>> }) => Metadata | Promise<Metadata>;
};

async function headOf(page: (typeof pages)[number], path: string): Promise<Metadata> {
  const pageModule = (await import(page.file)) as PageModule;
  if (pageModule.metadata) return pageModule.metadata;
  // A page that exports neither inherits the layout's head, which indexes.
  if (!pageModule.generateMetadata) return {};
  const values = (page.matcher.exec(path) ?? []).slice(1);
  const params = Object.fromEntries(page.params.map((param, index) => {
    const value = values[index] ?? "";
    return [param.name, param.catchAll ? value.split("/") : value];
  }));
  return await pageModule.generateMetadata({ params: Promise.resolve(params), searchParams: Promise.resolve({}) });
}

/*
  `/film` is noindex and advertised in neither file, so it is only readable here if this list
  names it -- and it is the positive control that keeps the reader honest without depending on
  what happens to be in llms.txt.
*/
/*
  The six draft cookbooks are advertised in none of the three files, so without this line no head
  is read for them and `isNoindex` throws rather than answering -- which is the right failure, and
  not one any assertion would reach. A draft is the case this reader exists for, so it is read.
*/
const READER_CONTROLS = [
  "/film",
  "/benchmarks",
  "/reproducibility",
  // The index (BA-210) for the same reason as its entries: advertised nowhere, so read here.
  "/cookbooks",
  ...COOKBOOK_SLUGS.map((slug) => `/cookbooks/${slug}`),
];

const heads = new Map<string, Metadata>();
for (const path of new Set([...sitemapPagePaths, ...llmsPaths, ...READER_CONTROLS])) {
  const page = pages.find((candidate) => candidate.matcher.test(path));
  // An advertised path that resolves to no page is its own failure, asserted below. It must not
  // take the whole file down at collect time.
  if (page) heads.set(path, await headOf(page, path));
}

/* Next accepts `robots` as an object or as the raw string, and absent means indexable. */
function declaresNoindex(head: Metadata): boolean {
  const robots = head.robots;
  if (typeof robots === "string") return /\bnoindex\b/.test(robots);
  return robots?.index === false;
}

const isNoindex = (path: string) => {
  const head = heads.get(path);
  // No silent `false`. A reader that answers "indexable" for a path whose head it never read is
  // precisely the failure this replaced.
  if (!head) throw new Error(`${path} resolves to no page.tsx, so no head was read for it`);
  return declaresNoindex(head);
};

describe("public surface: robots, sitemap and llms.txt agree", () => {
  it("has paths to check in all three files", () => {
    expect(sitemapPaths.length).toBeGreaterThan(20);
    expect(llmsPaths.length).toBeGreaterThan(20);
    expect(genericDisallow.length).toBeGreaterThan(0);
    // G2-046 follow-up: lastmod must survive a shallow clone (the production build), where git
    // dates are unavailable and the committed manifest in lib/sitemap-dates.ts is the only source.
    // Every entry dated, none in the future, and not one blanket build-time date shared by all.
    const lastModified = sitemapEntries.map((entry) => entry.lastModified);
    expect(lastModified.every((value) => value !== undefined)).toBe(true);
    const stamps = lastModified.map((value) => new Date(value as string | Date).getTime());
    expect(stamps.every((value) => Number.isFinite(value) && value <= Date.now())).toBe(true);
    expect(new Set(stamps).size).toBeGreaterThan(1);
    /*
      The docs search index and the sitemap's docs routes are both derived from
      DOCS_SECTIONS today, so they cannot disagree -- until somebody adds a fixed-path
      page under app/docs/ outside that list. Such a page would render, sit in neither
      the sitemap nor the search index, and every length check above would stay green.
      Pin the two slug sets to each other and the docs route tree to hub + [section],
      so that page fails here instead of shipping unfindable. A route.ts under
      app/docs/ (the search-index.json handler) is not a page and does not trip this.
    */
    const sitemapDocsSlugs = sitemapPaths
      .filter((path) => path.startsWith("/docs/"))
      .map((path) => path.slice("/docs/".length))
      // /docs/changelog answers 301 to /changelog (s56 PR-G): searchable in the docs, not listed.
      .concat("changelog")
      .sort();
    expect(sitemapDocsSlugs, "sitemap /docs/<slug> set vs docs search index slug set").toEqual(
      docsSearchIndex()
        .map((entry) => entry.slug)
        .sort(),
    );
    const docsPageRoutes = pages
      .map((page) => page.route)
      .filter((route) => route === "/docs" || route.startsWith("/docs/"))
      .sort();
    expect(docsPageRoutes, "app/docs page routes: a fixed-path page here is outside DOCS_SECTIONS").toEqual([
      "/docs",
      "/docs/[section]",
    ]);
  });

  it.each([...new Set([...sitemapPaths, ...llmsPaths])])("%s is a real route", (path) => {
    expect(isRealRoute(path), `${ORIGIN}${path} is advertised but no page.tsx resolves it`).toBe(true);
  });

  it.each([...new Set([...sitemapPaths, ...llmsPaths])])("%s is not disallowed for *", (path) => {
    expect(disallowedFor(path), `${ORIGIN}${path} is advertised and withheld by robots.txt`).toEqual([]);
  });

  /*
    The third pairing, and the one that was missing while the other two passed.

    `llms.txt` and `sitemap.xml` both advertise; the checks above only ask whether what they
    advertise exists and is allowed. `/reproducibility` was in `llms.txt`, live, allowed, and in
    neither list of the sitemap, and every assertion in this file was green -- because none of
    them read the two advertising files against each other.

    The exemption is narrow on purpose. A sitemap entry asks a search engine to index; a page
    that declares `robots: { index: false }` asks it not to; listing such a page in the sitemap
    would be the site contradicting itself, so the guard reads the page's own metadata and
    accepts exactly that case. Anything else advertised to models and withheld from crawlers is
    drift, and fails here.
  */
  it.each([...new Set(llmsPaths)])("%s is in the sitemap, or declares itself noindex", (path) => {
    if (sitemapPaths.includes(path)) return;
    // A route handler (the Atom feed) is not a page: it has no head to declare noindex and is not a
    // sitemap candidate, so the reading map may name it.
    if (!resolvesToPage(path) && handlerRoutes.includes(path)) return;
    expect(isNoindex(path), `${ORIGIN}${path} is in llms.txt but in neither the sitemap nor a noindex page`).toBe(true);
  });

  /*
    The exemption above is only worth having if it can tell the two cases apart, and a metadata
    regex that silently stopped matching would turn this whole class green by exempting
    everything. Both directions are named.
  */
  /*
    The one route this campaign adds, and the two ways it could be added wrongly.

    A hub that is not in the sitemap is reachable only through the five detail pages that link
    back to it, and a hub that declares itself noindex while sitting in the sitemap is the exact
    contradiction the exemption above exists to allow for /reproducibility and to refuse
    everywhere else.
  */
  it("advertises the solutions hub as an indexable route", () => {
    expect(sitemapPaths, "/solutions is the entry to the five solution pages").toContain("/solutions");
    expect(isRealRoute("/solutions")).toBe(true);
    expect(isNoindex("/solutions"), "the hub is advertised, so it may not opt out of search").toBe(false);
  });

  /*
    D11. `/arena` publishes no comparison yet, so it is delisted rather than noindexed-and-still-
    advertised. The sitemap and `RESOURCE_LINKS` dropped it and the footer dropped it; `llms.txt`
    kept offering it, and the guard above admits that because the page declares itself noindex --
    the exemption written for `/reproducibility`, which is the one deliberate llms-only URL.

    The route still answers so an existing link does not 404. `/cookbooks` is held to the same
    rule in `lib/cookbook-content.test.ts`: out of the sitemap and out of llms.txt, both.
  */
  /*
    2026-11-10 (founder direction): intended re-pin. /arena is retired. It has no page, it is
    advertised nowhere, and an existing link lands on /benchmarks through a permanent redirect.
  */
  it("retires /arena: no page, advertised nowhere, and a permanent redirect to /benchmarks", async () => {
    expect(pages.some((page) => page.route === "/arena"), "the /arena page is deleted").toBe(false);
    expect(sitemapPaths).not.toContain("/arena");
    expect(llmsPaths).not.toContain("/arena");
    const { default: config } = await import("../next.config.mjs");
    expect(await config.redirects!()).toContainEqual({ source: "/arena", destination: "/benchmarks", permanent: true });
  });
  it("reads noindex from the page rather than assuming it", () => {
    // Conversion pass 2026-11-09: /reproducibility left the llms-only exemption for the sitemap.
    expect(isNoindex("/reproducibility"), "the indexed proof page reads as noindex").toBe(false);
    expect(sitemapPaths).toContain("/reproducibility");
    expect(isNoindex("/benchmarks"), "an indexable page reads as noindex, so the exemption admits anything").toBe(false);
    expect(isNoindex("/film"), "a noindex page nothing advertises reads as indexable, so heads are not being read").toBe(true);
  });

  /*
    The integration the old source regex broke on, asserted on the two halves directly.

    The reader's input is whatever a page's head evaluates to, so `pageMetadata`'s spelling and a
    metadata literal are the same fact to it. Read from source they were not: the helper composes
    `robots` in `lib/page-seo.ts` and the calling page contains no `robots:` text, which made every
    helper-built draft read as indexable.
  */
  it("reads a head built by pageMetadata the same as a metadata literal", () => {
    const draft = { title: "Draft cookbook — TAVONEL", description: "A cookbook record that is not approved yet, described in a sentence long enough for a search result to print.", canonical: "/cookbooks/draft" };
    expect(declaresNoindex(pageMetadata({ ...draft, index: false })), "pageMetadata({ index: false }) does not read as noindex").toBe(true);
    expect(declaresNoindex(pageMetadata(draft)), "an approved record reads as noindex, so the reader refuses everything").toBe(false);
  });

  /*
    GX-01 (founder, 2026-11-09, `docs/policy/DECISION_LOG_2026-11-09.md`): search crawlers and the
    named AI crawlers read the public marketing pages, and every one of them inherits exactly the
    private list `*` has. A rule that let one of them past a path `*` is withheld from would be a
    leak written as an optimisation. Bytespider alone stays refused.
  */
  const SEARCH_TOKENS = ["OAI-SearchBot", "PerplexityBot", "ClaudeBot", "Googlebot"];
  const AI_TOKENS = ["GPTBot", "Google-Extended", "anthropic-ai", "Claude-SearchBot", "CCBot", "Applebot-Extended", "Meta-ExternalAgent"];

  it("allows the search and AI crawlers by name, each with the same private list as *", () => {
    expect(ALLOW_RULES.map((rule) => rule.userAgent)).toEqual([...SEARCH_TOKENS, ...AI_TOKENS, "*"]);
    for (const rule of ALLOW_RULES) {
      expect(rule.allow, `${String(rule.userAgent)} must allow the public surface`).toEqual(["/", "/api/opengraph-image"]);
      expect(rule.disallow, `${String(rule.userAgent)} disagrees with *`).toEqual(genericDisallow);
    }
    for (const path of ["/api/", "/auth/", "/login", "/workspace", "/customers", "/research/experiments", "/film-2", "/film-3", "/film-4", "/dev/"]) {
      expect(genericDisallow, `${path} must stay withheld from every crawler`).toContain(path);
    }
  });

  it("lets every crawler fetch the share card of a page it may read", () => {
    const cards = findFiles(appDirectory, "opengraph-image.tsx").map((path) => `/${[...segmentsOf(path, "opengraph-image.tsx"), "opengraph-image"].join("/")}`);
    expect(cards).toContain("/api/opengraph-image");
    for (const rule of ALLOW_RULES) {
      /* The longest matching rule wins, and Allow wins a tie. */
      const longest = (tokens: string | string[] | undefined, path: string) => Math.max(0, ...[tokens ?? []].flat().filter((token) => path.startsWith(token)).map((token) => token.length));
      const withheld = cards.filter((card) => longest(rule.disallow, card) > longest(rule.allow, card));
      expect(withheld, `${String(rule.userAgent)} cannot fetch these share cards`).toEqual([]);
    }
  });

  it("names every token once, so no parser has to choose between two groups", () => {
    const agents = allRules.map((rule) => String(rule.userAgent));
    expect(new Set(agents).size).toBe(agents.length);
  });

  it("keeps Bytespider disallowed everywhere, and nothing else", () => {
    expect(BLOCKED_RULES.map((rule) => rule.userAgent)).toEqual(["Bytespider"]);
    for (const rule of BLOCKED_RULES) {
      expect(rule.disallow, `${String(rule.userAgent)} must be disallowed at the root`).toBe("/");
      expect(rule.allow, `${String(rule.userAgent)} must not carry an allow rule`).toBeUndefined();
    }
  });

  it("states the same policy in CRAWLER_POLICY.md and llms.txt", () => {
    const llms = readFileSync(resolve(import.meta.dirname, "../public/llms.txt"), "utf8");
    expect(crawlerPolicy, "the policy cites the decision it implements").toContain("GX-01");
    expect(crawlerPolicy, "robots.txt is a request, not a technical measure").toContain("not access control");
    for (const token of [...SEARCH_TOKENS, ...AI_TOKENS, "Bytespider"]) {
      const tick = String.fromCharCode(96);
      expect(crawlerPolicy, "a token is classified in the policy").toContain(tick + token + tick);
      expect(llms, `${token} is named in llms.txt`).toContain(token);
    }
    for (const token of ["Amazonbot", "Diffbot", "Omgilibot", "Timpibot", "PanguBot"]) {
      expect(crawlerPolicy, `${token} has to stay named as open`).toContain(token);
    }
    expect(crawlerPolicy, "the document has to keep an open list at all").toContain("Still open");
  });
});

/*
  A Disallow line is a claim that there is something there to withhold.

  Four of them -- `/research/experiments`, `/film-2`, `/film-3`, `/film-4` -- were reported as
  pointing at nothing and proposed for deletion. All four resolve to `notFound()` stubs that exist
  so a withdrawn URL keeps returning a stable 404, and the disallow line is what stops a crawler
  re-walking it every pass. That is a decision worth keeping, and worth being able to tell apart
  from a leftover, which is the whole job of these two assertions: a token that answers to nothing
  is a leftover, and a token that answers only with an unexplained 404 is indistinguishable from
  one.
*/
describe("public surface: every disallowed path is deliberate", () => {
  it.each(genericDisallow)("%s withholds something that exists", (token) => {
    expect(withheldBy(token).length, `robots.txt disallows ${token} and no page or route handler answers it`).toBeGreaterThan(0);
  });

  it.each(genericDisallow)("%s is a live surface or an annotated retired URL", (token) => {
    const stub = pages.find((page) => page.route === token && page.alwaysNotFound);
    expect(
      stub === undefined || stub.retiredStub,
      `${token} is disallowed and 404s without saying it is a retired URL -- annotate it or drop the disallow line`,
    ).toBe(true);
  });

  /*
    Same reason as the noindex reader above: an annotation check that stopped recognising the
    annotation would pass every path by finding no stub at all. (A second assertion, that a live
    page mentioning the stub sentence in a comment is not read as a 404, named
    /product/continuous-knowledge and went with that page in 3-8a.)
  */
  it("recognises the retired-URL stubs it is guarding, and nothing else", () => {
    expect(pages.filter((page) => page.retiredStub).map((page) => page.route).sort()).toEqual(["/customers", "/film-2", "/film-3", "/film-4", "/research/experiments"]);
  });
});

/*
  §12.1: only an approved page goes in the sitemap -- checked as the contradiction it produces
  rather than as a list of drafts.

  There is no publication flag in the content layer, and this campaign deliberately does not add
  one: a page that is not approved yet declares `robots: { index: false }` and stays out of
  `sitemap.ts`, and both change in the commit that approves it. What was missing is the direction
  nothing read. The guards above ask whether an advertised path exists and whether robots.txt
  withholds it; none of them asked whether the page itself says no. So a draft added to `ROUTES`
  by a hand that forgot the other half rendered a sitemap asking a crawler to index a page whose
  own head refuses, and every assertion in this file was green.

  That is the entire draft gate for `/cookbooks/[slug]`, whose records carry
  `publication: 'draft'`. It needs no new classification file -- `route-classification.json` is
  the CSRF credential matrix for API routes and has nothing to do with page publication -- and no
  new list here.
*/
describe("public surface: the sitemap advertises only approved pages", () => {
  it("lists no page that declares itself noindex", () => {
    const contradictions = sitemapPagePaths.filter((path) => isNoindex(path));
    expect(contradictions, "in the sitemap and noindex: the site asks a crawler to index a page whose own head refuses").toEqual([]);
  });

  /* The reader, both ways. A noindex test that stopped recognising noindex would pass everything. */
  it("still knows a noindex page when it reads one", () => {
    expect(isNoindex("/film"), "the standing noindex example no longer reads as noindex").toBe(true);
    expect(sitemapPaths).not.toContain("/film");
    expect(sitemapPaths).toContain("/pricing");
  });

  /*
    The one place the llms.txt exemption must not reach.

    A noindex page is allowed in `llms.txt` -- `/reproducibility` is there on purpose, and the
    guard above admits exactly that case. A draft is different in kind: it is unapproved copy,
    not approved copy withheld from search, so advertising it to models is publishing it. The
    set below is empty until the cookbooks lane lands its six draft records, which makes this a
    gate rather than a measurement, and it is written as a gate on purpose.
  */
  it("offers a /cookbooks URL to models only once it is approved", () => {
    for (const path of [...new Set(llmsPaths)].filter((path) => path.startsWith("/cookbooks"))) {
      expect(isRealRoute(path), `${ORIGIN}${path} is in llms.txt but no page resolves it`).toBe(true);
      expect(sitemapPaths, `${ORIGIN}${path} is offered to models while it is still a draft`).toContain(path);
    }
  });
});

/*
  §12.4 -- the Korean subtree, and the three ways an hreflang scaffold is wrong.

  It can annotate a language the document does not declare, it can omit the page carrying it
  from its own alternate set, and it can be enforced by a redirect that hides the other language
  from the reader who wanted it. `lib/page-seo.ts` refuses the second at build time; the first
  and the third are facts about files, so they are read here.
*/
describe("public surface: the Korean subtree is retired (GX-02, founder, 2026-11-09)", () => {
  const koreanPages = pages.filter((page) => page.route === "/ko" || page.route.startsWith("/ko/"));
  const isKorean = (path: string) => path === "/ko" || path.startsWith("/ko/");

  it("has no page sources left in the tree, and advertises no /ko URL", () => {
    expect(koreanPages.map((page) => page.route).sort()).toEqual([]);
    expect(sitemapPaths.filter(isKorean), "a /ko URL redirects and must not be in the sitemap").toEqual([]);
    expect(llmsPaths.filter(isKorean), "a /ko URL redirects and must not be in llms.txt").toEqual([]);
  });

  it("answers every /ko URL with a temporary 307 redirect to its English page", async () => {
    const { default: config } = await import("../next.config.mjs");
    const redirects = await config.redirects!();
    expect(redirects).toContainEqual({ source: "/ko", destination: "/", permanent: false });
    expect(redirects).toContainEqual({ source: "/ko/:path*", destination: "/:path*", permanent: false });
  });
});

/*
  Every page the site asks to have indexed can also be measured.

  /ko was found by hand, and `/solutions` and `/trust` were then found the same way at stage-B
  integration -- a new hub and the trust index, both advertised in the sitemap and neither on the
  consented set, so a visitor who arrived on them counted nowhere. Three by hand is the point:
  the set is maintained beside the sitemap and nothing compared the two, so the next page added
  would have been missed as well. This derives the expectation from the sitemap instead.

  It is deliberately one-directional. A path on the consented set that is not in the sitemap is
  normal -- `/` is generated, the docs sections are generated, and a page may be measured
  without being advertised. The reverse is the defect.
*/
describe("public surface: what is advertised is what is measured", () => {
  /*
    The one deliberate exception (s56): the browser-only tools. Each prints "your input never leaves your
    device", and the way to keep that without leaning on a vendor's masking is to run no analytics there.
    Named one by one, so a forgotten page still fails.
  */
  const UNMEASURED_BY_DESIGN = ["/tools/pdf-rotation-checker", "/tools/citation-checker"];

  it("has every sitemap path on the consented analytics set", () => {
    const unmeasured = sitemapPagePaths.filter((path) => publicPageLocation(path) === null);
    expect(unmeasured, "advertised in the sitemap and measured nowhere").toEqual(UNMEASURED_BY_DESIGN);
  });

  it("still refuses the private paths, so this is not a blanket allow", () => {
    for (const path of ["/workspace", "/workspace/sources", "/login", "/auth/callback", "/api/contact", "/dev/tokens"]) {
      expect(publicPageLocation(path), `${path} must not be measured`).toBeNull();
    }
  });

  /*
    No forced geo redirect. `middleware.ts` mints a CSP nonce and routes nothing, and the build
    uses no Next `i18n` block -- which is the feature that would prefix and redirect every URL.
    A general 301 is not forbidden here; §12.1 asks for accurate ones. Sending a reader to a
    language because of where they connected from is what is forbidden.
  */
  it("sends nobody to a language they did not ask for", () => {
    const middleware = readFileSync(resolve(import.meta.dirname, "../middleware.ts"), "utf8");
    expect(middleware).not.toMatch(/NextResponse\.redirect|accept-language|acceptLanguage|locale/i);
    expect(readFileSync(resolve(import.meta.dirname, "../next.config.mjs"), "utf8")).not.toMatch(/\bi18n\b/);
  });
});

/*
  The six drafts, read the same way every other page is read.

  This is where the two lanes had to meet and where nothing would have caught them missing each
  other. The cookbooks lane asserts `noindex` with a regex over its own page source; that regex is
  true today and says nothing about the value Next actually puts in the head, which is the exact
  blindness the reader above was repaired for. The seo-i18n lane's guard reads evaluated heads, but
  only for paths one of the three public files advertises -- and a draft is advertised nowhere, so
  the six routes it was written to protect were the six it never looked at.

  So the cookbook paths join READER_CONTROLS and are asserted from the head: noindex per slug,
  absent from the sitemap, absent from llms.txt. The reader needed no extension for the dynamic
  route -- `headOf` already calls `generateMetadata` with the params of the path it was handed --
  and the canonical assertion below is what proves that rather than assuming it: a reader that
  evaluated the file once, for one slug, would return the same canonical six times.
*/
describe("public surface: the draft cookbooks", () => {
  const cookbookPaths = COOKBOOK_SLUGS.map((slug) => `/cookbooks/${slug}`);

  it("has an index, one record route and six records, and reads a head for each", () => {
    /*
      BA-210. This pinned the absence of an index, which was the defect: the six pages were
      reachable from nowhere and each emitted a one-node breadcrumb trail for a parent that
      answered 404. The index exists now and carries the same refusal its entries do, which is
      the assertion below -- the guard moved from "there is no hub" to "the hub is not advertised
      either", and the sitemap and llms.txt assertions cover both routes unchanged.
    */
    expect(pages.filter((page) => page.route.startsWith("/cookbooks")).map((page) => page.route).sort()).toEqual([
      "/cookbooks",
      "/cookbooks/[slug]",
    ]);
    expect(cookbookPaths).toHaveLength(6);
    for (const path of ["/cookbooks", ...cookbookPaths]) expect(isRealRoute(path), path).toBe(true);
  });

  /*
    EN-0 (ENABLEMENT-GAP 4.0 item 1). The index is advertised; the six records are not.

    The hub was noindex because every entry is a draft, which left it reachable from nowhere a
    reader looks -- the user manual this release prepares links it, and a manual cannot send a
    reader to a page the site itself hides. The index states on its own first screen that every
    guide is published ahead of a recorded run, so advertising it publishes that sentence and the
    six titles, not a result. Each record keeps its own noindex until it is approved.
  */
  it("advertises the index, which says on its face that every guide is ahead of a recorded run", () => {
    expect(isNoindex("/cookbooks"), "the index is linked from Resources and the docs hub, so it may not opt out of search").toBe(false);
    expect(sitemapPaths).toContain("/cookbooks");
    expect(heads.get("/cookbooks")?.alternates?.canonical).toBe("/cookbooks");
  });

  it.each(COOKBOOK_SLUGS)("/cookbooks/%s declares noindex in the head it renders", (slug) => {
    const path = `/cookbooks/${slug}`;
    expect(isNoindex(path), `${ORIGIN}${path} is a draft whose own head does not refuse indexing`).toBe(true);
    // Per URL, not per file: a reader that resolved the dynamic route once would answer the same
    // canonical for all six, and the guard would be reading one page's head six times.
    expect(heads.get(path)?.alternates?.canonical).toBe(path);
  });

  it("advertises none of them while every record is a draft", () => {
    const drafts = COOKBOOKS.filter((record) => record.publication === "draft").map((record) => `/cookbooks/${record.slug}`);
    expect(drafts).toEqual(cookbookPaths);
    // The six records only; the index above is advertised on purpose.
    expect(sitemapPaths.filter((path) => path.startsWith("/cookbooks/"))).toEqual([]);
    expect(llmsPaths.filter((path) => path.startsWith("/cookbooks/"))).toEqual([]);
  });

});

/*
  hreflang, and the seven pages that were claiming a Korean counterpart they do not have.

  Stage-A open risk 2. The reverse half of `/ko`'s pair was declared on the root layout, and
  layout metadata is inherited by every page that declares no `alternates` of its own -- which in
  the built output was `_not-found`, five retired-URL stubs and one permanent redirect, each
  annotated as having a Korean alternate. Harmless while they 404; a wrong annotation on a real
  page the day one of those paths becomes one.

  Three assertions, because the defect can come back three ways: the pair returning to the layout,
  a third page declaring a pair for a counterpart that does not exist, and a page that opts out of
  search carrying one anyway. The last is evaluated from the head rather than read from the file,
  which is what makes it true of the six draft cookbooks as well.
*/
describe("hreflang is declared only where a counterpart exists", () => {

  it("is not on the root layout, where every page would inherit it", () => {
    const layout = readFileSync(resolve(import.meta.dirname, "../app/layout.tsx"), "utf8");
    expect(layout, "the layout still declares the canonical safety net").toContain('canonical: "/"');
    expect(layout, "a pair here is inherited by every page that declares no alternates of its own")
      .not.toMatch(/^\s*languages:/m);
  });

  it("is declared by no reachable page: each one is its own canonical and names no alternate", () => {
    const declaring = pages
      .filter((page) => /languages:/.test(readFileSync(page.file, "utf8")))
      .map((page) => page.route)
      .filter((route) => route !== "/ko" && !route.startsWith("/ko/"));
    expect(declaring, "GX-02 retired /ko, so no English page has a counterpart left to name").toEqual([]);
  });

  it("is on no page that asks not to be indexed", () => {
    const noindex = [...heads].filter(([, head]) => declaresNoindex(head));
    // Not vacuous: the drafts and /film are noindex, and they are in the map.
    expect(noindex.length).toBeGreaterThanOrEqual(COOKBOOK_SLUGS.length);
    for (const [path, head] of noindex) {
      expect(head.alternates?.languages, `${path} is noindex and must claim no alternate`).toBeUndefined();
    }
  });

  /*
    BQ-114. A stub may now declare a head; what it may not declare is a counterpart.

    This read "declares no head of its own at all", which was true of all five stubs and was
    the cheapest way to prove none of them carried an hreflang pair. It also pinned the defect:
    a page that declares no metadata inherits the root layout's, so /customers served the
    homepage's title, description and share card with a 404 status. The rule this test exists
    for is the pair, so the pair is what it asserts -- alongside the noindex a retired URL owes
    a crawler, which the old shape could not ask for because a stub had no head to read.
  */
  it("is on no retired-URL stub, and every stub declares a noindex head with no canonical", () => {
    const stubs = pages.filter((page) => page.retiredStub);
    expect(stubs.length, "the retired stubs are the pages this risk was about").toBeGreaterThanOrEqual(5);
    const shared = readFileSync(resolve(import.meta.dirname, "./not-found-metadata.ts"), "utf8");
    expect(shared, "the shared not-found head asks not to be indexed").toMatch(/index: false/);
    expect(shared, "the shared not-found head must not self-canonicalise").toMatch(/canonical: null/);
    for (const stub of stubs) {
      const source = readFileSync(stub.file, "utf8");
      expect(source, `${stub.route} must not claim a Korean counterpart`).not.toMatch(/languages:/);
      expect(
        source,
        `${stub.route} declares no head, so its 404 inherits the root layout's homepage head`,
      ).toMatch(/export const metadata[^=]*=\s*(NOT_FOUND_METADATA|\{)/);
      if (source.includes("NOT_FOUND_METADATA")) {
        expect(source, `${stub.route} imports the shared not-found head`).toMatch(/from "@\/lib\/not-found-metadata"/);
        continue;
      }
      expect(source, `${stub.route} declares a head and must ask not to be indexed`).toMatch(/index: false/);
      expect(source, `${stub.route} declares a head and must not self-canonicalise`).toMatch(/canonical: null/);
    }
  });
});

/*
  The public surface states decisions, never the paperwork behind them.

  `docs/policy/DECISION_LOG_2026-09-11.md` records which 2026-09-11 values were decided by the
  orchestrator under the founder's delegation, and its "Public wording of delegated values"
  section settles how they are published: a document still being reviewed says "under review", a
  stated commitment carries no process label, and the provenance stays in the log and in a comment
  above the value in the source. The founder's merge of the pull request that carries the log is
  the confirmation.

  This is the site-wide half of the pins in `lib/trust-page-answers.test.ts` and
  `lib/support-targets.test.ts`. Those hold one page and one constant; this one reads every page
  the route tree has, plus the five modules that supply money and plan copy to several pages at
  once, because the failure being guarded is a label surviving on the one surface nobody pinned.

  Comments are the intended home for the provenance, so they are removed before the ban runs --
  block comments, and whole lines that begin with `//`. Not a blanket `//` strip: a URL in the
  copy carries one, and eating the rest of that line would hide real text from the ban.
*/
describe("public surface: no process vocabulary in published copy", () => {
  const MODULES = [
    "components/pricing-page-client.tsx",
    "components/recipe-preflight.tsx",
    "lib/docs-content.ts",
    "lib/cookbook-content.ts",
    "lib/support-targets.ts",
  ];
  const sources = [
    ...findFiles(appDirectory, "page.tsx").map((file) => [relative(appDirectory, file), file] as const),
    ...MODULES.map((path) => [path, resolve(import.meta.dirname, "..", path)] as const),
  ];
  const rendered = (file: string) =>
    readFileSync(file, "utf8")
      .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
      .join("\n");

  it("reads every page the route tree has, and the shared copy modules", () => {
    expect(sources.length).toBeGreaterThan(40);
  });

  it.each(sources)("%s prints no delegation vocabulary and no log id", (_name, file) => {
    const copy = rendered(file);
    for (const process of ["delegated decision", "pending the founder", "under the founder's delegation"]) {
      expect(copy.toLowerCase(), `"${process}" is process vocabulary, not customer copy`)
        .not.toContain(process.toLowerCase());
    }
    expect(copy, "a decision-log id is an internal reference").not.toMatch(/FD-\d\d/);
    expect(copy, "and the founder is never presented as the author of a delegated decision")
      .not.toMatch(/founder decided|decided by the founder/i);
  });

  /*
    Not vacuous, in the direction that matters: the provenance has to still exist somewhere in the
    source, or this ban would be satisfied by deleting it rather than by moving it into a comment.
  */
  it("keeps the provenance beside each source that owns a delegated value", () => {
    for (const path of [
      "app/refunds/page.tsx",
      /*
        Landing V2, 2026-09-19. /ko carries no delegated value any more, so it carries no
        provenance either -- the FD-02 activation fold left the entry page with the rest of the
        pricing detail (§35: the plan conditions belong on the page that maintains them). The row
        is removed rather than kept vacuous, and the loss is a reported one: those three Korean
        sentences are published nowhere else on the site today.
      */
      "components/pricing-page-client.tsx",
      "lib/docs-content.ts",
      "lib/cookbook-content.ts",
      "lib/support-targets.ts",
    ]) {
      const source = readFileSync(resolve(import.meta.dirname, "..", path), "utf8");
      expect(source, `${path} owns a delegated value and must cite the log row`)
        .toContain("docs/policy/DECISION_LOG_2026-09-11.md");
      expect(source, `${path} must name the row it came from`).toMatch(/FD-\d\d/);
    }
  });
});

/*
  The three facts this campaign added to the sitemap, each checked as the thing that would be
  wrong if it regressed rather than as a copy of the file that produces it.
*/
describe("public surface: the sitemap says when, and names the feed", () => {
  /*
    G2-046. The entries carried `changefreq` and `priority` -- both ignored by Google -- and no
    `lastmod`, which is the one it reads.

    Not asserted: that the dates differ from one another. `app/sitemap.ts` reads them from
    `git log -1` per route file, and a shallow clone (which is what `actions/checkout` produces by
    default) legitimately answers with the tip commit for every path. All-or-nothing plus "not in
    the future" is what is true in a full clone and a shallow one alike, and a date in the future
    is the actual failure mode of a hand-written or clock-derived value.
  */
  it("gives every entry a real modification date, or none of them one", () => {
    const dated = sitemapEntries.filter((entry) => entry.lastModified !== undefined);
    expect(
      dated.length === 0 || dated.length === sitemapEntries.length,
      "some entries carry lastmod and some do not, which is a partial read rather than a policy",
    ).toBe(true);
    const now = Date.now();
    for (const entry of dated) {
      expect(entry.lastModified, `${entry.url} has a lastmod that is not a date`).toBeInstanceOf(Date);
      expect(new Date(entry.lastModified as Date).getTime(), `${entry.url} was modified in the future`).toBeLessThanOrEqual(now);
    }
  });

  /*
    T1-013. The Atom feed was reachable only from a `<link rel="alternate">` in one page's head,
    which is how a browser finds it and not how an indexer does.
  */
  it("keeps the changelog feed out of the sitemap, which lists HTML pages only, while the handler still exists", () => {
    expect(sitemapPaths, "an Atom feed is not an indexable page").not.toContain("/changelog/feed.xml");
    expect(handlerRoutes, "llms.txt still names the feed, so the handler must exist").toContain("/changelog/feed.xml");
    expect(sitemapHandlerPaths, "every sitemap entry must resolve to an HTML page").toEqual([]);
  });

  /*
    T1-008 / G1-028 / G2-027 -- every advertised page has a share card, checked as a file beside
    the page rather than by parsing a rendered head.

    The mechanism is why that is the right check. A page's own `openGraph` object replaces the
    inherited one rather than merging into it, so the root `app/opengraph-image.tsx` reached `/`
    and nothing else, and the only thing that puts an image back is a metadata file in the page's
    own route segment. A page added without one unfurls as a bare line of text in Slack, which
    nobody notices until someone shares it.
  */
  it("has an opengraph-image beside every page the sitemap advertises", () => {
    const missing = sitemapPagePaths.filter((path) => {
      const page = pages.find((candidate) => candidate.matcher.test(path));
      if (!page) return true;
      return !readdirSync(resolve(page.file, "..")).includes("opengraph-image.tsx");
    });
    expect(missing, "advertised in the sitemap and shares with no card").toEqual([]);
  });

  /*
    og:image:alt was one sentence on every card ("TAVONEL share card -- Knowledge compiled with ...")
    while the image itself carries the route's own title (SEO audit P3-4). Next reads `alt` as a plain
    export of each opengraph-image file, so a static card sets it from the same title it hands to
    `ogCard`. A dynamic segment cannot read route params from a static export, so it exports
    `generateImageMetadata` and returns the alt for the concrete params; Next puts that on the image
    and routes the request to the same renderer. Every card is covered, with no generic-alt list left.
  */
  describe("og:image:alt names the route, not the brand line", () => {
    type ImageMeta = { id?: string | number; alt?: string; contentType?: string; size?: { width: number; height: number } };
    type CardModule = {
      alt?: string;
      generateStaticParams?: () => Record<string, string>[] | Promise<Record<string, string>[]>;
      generateImageMetadata?: (props: { params: Record<string, string> }) => ImageMeta[] | Promise<ImageMeta[]>;
    };
    const cards = findFiles(appDirectory, "opengraph-image.tsx")
      .map((file) => ({ file, rel: relative(appDirectory, file).split(sep).join("/") }))
      .sort((a, b) => a.rel.localeCompare(b.rel));
    const isDynamic = (rel: string) => rel.includes("[");
    const load = async (file: string) => (await import(/* @vite-ignore */ file)) as CardModule;
    const altOf = async (file: string) => (await load(file)).alt;
    const seen = new Map<string, string>();
    const claim = (alt: string | undefined, owner: string) => {
      expect(alt, `${owner} has no alt`).toBeTruthy();
      expect(alt, `${owner} still exports the generic alt`).not.toBe(genericAlt);
      expect(alt, owner).toMatch(/^TAVONEL share card: \S/);
      expect(alt!.length, `${owner} alt is longer than 125 characters`).toBeLessThanOrEqual(125);
      expect(seen.get(alt!), `${owner} and ${seen.get(alt!)} share the alt "${alt}"`).toBeUndefined();
      seen.set(alt!, owner);
    };

    it("gives every static card its own alt, unique and plain", async () => {
      const own = cards.filter(({ rel }) => !isDynamic(rel));
      expect(own.length, "the static set should be most of the cards, not a stub").toBeGreaterThan(25);
      for (const { file, rel } of own) claim(await altOf(file), rel);
    });

    it("gives every dynamic card a per-route alt through generateImageMetadata", async () => {
      const dynamic = cards.filter(({ rel }) => isDynamic(rel));
      expect(dynamic.length, "the dynamic segments are the three card templates").toBe(3);
      for (const { file, rel } of dynamic) {
        const mod = await load(file);
        expect(typeof mod.generateImageMetadata, `${rel} must export generateImageMetadata`).toBe("function");
        expect(typeof mod.generateStaticParams, `${rel} must enumerate its routes`).toBe("function");
        const paramsList = await mod.generateStaticParams!();
        expect(paramsList.length, `${rel} routes`).toBeGreaterThan(0);
        for (const params of paramsList) {
          const entries = await mod.generateImageMetadata!({ params });
          expect(entries.length, `${rel} ${JSON.stringify(params)}`).toBe(1);
          const [entry] = entries;
          expect(entry.id, `${rel} ${JSON.stringify(params)} has no image id`).toBeTruthy();
          expect(entry.contentType, `${rel} ${JSON.stringify(params)}`).toBe("image/png");
          claim(entry.alt, `${rel} ${JSON.stringify(params)}`);
        }
        // An unknown slug must not invent a preview alt for a page that 404s.
        expect(await mod.generateImageMetadata!({ params: { section: "not-a-section", slug: "not-a-slug" } })).toEqual([]);
      }
    });

    /*
      twitter:image:alt (SEO audit P3-4) is derived, not declared. Next mirrors openGraph.images
      into twitter:image when no twitter image is set, keeps each image object's `alt`, and writes
      it as twitter:image:alt (`postProcessMetadata` / `resolveTwitter` in 15.5.24). Verified on
      the production head: og:image:alt and twitter:image:alt carry the same sentence. A page that
      declared its own `twitter.images` without `alt` would silently drop twitter:image:alt, so
      pin that no page or layout sets twitter metadata at all -- the per-route OG alt test above
      then owns both tags. `e2e/support/v34-seo.ts` checks the rendered head for equality.
    */
    it("leaves twitter card metadata to Next's mirror of the OG card", () => {
      const sources = [
        ...findFiles(appDirectory, "layout.tsx"),
        ...findFiles(appDirectory, "page.tsx"),
        resolve(import.meta.dirname, "page-seo.ts"),
        resolve(import.meta.dirname, "v34/route-metadata.ts"),
      ];
      for (const file of sources) {
        const source = readFileSync(file, "utf8")
          .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ")
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/^\s*\/\/.*$/gm, "");
        expect(source, `${relative(appDirectory, file)} declares twitter metadata, which can shadow the OG card alt`).not.toMatch(/\btwitter\s*:/);
      }
    });
  });
});

/*
  The head facts this campaign fixed, read from the files that decide them.

  Each is a value that renders, looks right in a browser, and is wrong -- the class of defect a
  rendering check cannot see, which is why they are pinned as source.
*/
describe("public surface: the head is in the head, and says its own address", () => {
  const nextConfigSource = readFileSync(resolve(import.meta.dirname, "../next.config.mjs"), "utf8");

  /*
    T1-002 / G2-033. Next streams `metadata` into the body after `</head>` on a dynamically
    rendered route unless the user agent matches `htmlLimitedBots`. `/` and `/pricing` are both
    `force-dynamic`, so title, description, canonical, the hreflang pair and every og:* tag
    arrived ~20KB into the body for every browser, unfurler and simple parser -- measured on
    production 2026-09-15 as the head ending at byte 2,113 and <title> appearing at byte 22,911.

    A match-all regex is the whole fix, and there is no other switch in 15.5.24. The assertion is
    that the regex matches an ordinary browser rather than that the key is present, because
    `htmlLimitedBots` narrowed to a list of bots is the default behaviour wearing a config line.
  */
  it("serves blocking metadata to every user agent, not only to bots", () => {
    const declared = /htmlLimitedBots:\s*\/(.*?)\/([a-z]*),/.exec(nextConfigSource);
    expect(declared, "next.config.mjs must declare htmlLimitedBots as a RegExp literal").toBeTruthy();
    const pattern = new RegExp(declared![1], "i");
    for (const ua of [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
      "Googlebot",
      "Slackbot-LinkExpanding 1.0",
      "facebookexternalhit/1.1",
    ]) {
      expect(pattern.test(ua), `${ua} would still be served its metadata after </head>`).toBe(true);
    }
  });

  /*
    T1-009. `preload` is what hstspreload.org requires a header to say before the domain may be
    submitted at all; the submission itself is the founder's action and is not automated here.
  */
  it("states the preload directive on HSTS", () => {
    expect(nextConfigSource).toContain('value: "max-age=31536000; includeSubDomains; preload"');
  });

  /*
    G2-029. The root layout declares `canonical: "/"` as the safety net for pages that declare
    none, and the 404 declared none -- so every junk URL anyone had ever linked was telling a
    crawler its content is the homepage's, with the homepage's title and description on the share
    card. `null` removes the tag rather than pointing it elsewhere: one component answers for
    every unmatched path, so there is no address to prefer.
  */
  it("gives the 404 its own head and no canonical at all", async () => {
    const head = (await import("@/app/not-found")).metadata;
    expect(head.alternates?.canonical, "a 404 that canonicalises to the homepage lends it every junk URL").toBeNull();
    expect(String(head.title)).toMatch(/not found/i);
    expect(head.description, "the 404 must not inherit the homepage's description").toBeTruthy();
    // Read as source rather than imported: `app/layout.tsx` calls next/font at module scope, which
    // has no loader under vitest.
    expect(readFileSync(resolve(appDirectory, "layout.tsx"), "utf8"), "the 404 is printing the layout's description").not.toContain(String(head.description));
  });

  /*
    SEO audit P3-5, the 404 robots pair. Next writes `<meta name="robots" content="noindex">` on
    every 404 response by itself; the explicit `{ index: false, follow: true }` on not-found.tsx
    added a second tag beside it (`noindex, follow`), measured in the production head. One tag is
    one instruction; removing the declaration leaves Next's `noindex` (follow stays default) as
    the only one.
  */
  it("leaves Next's own noindex as the 404's only robots tag", async () => {
    const head = (await import("@/app/not-found")).metadata;
    expect(head.robots, "a second robots declaration on the 404 puts two robots tags in the head").toBeUndefined();
    const source = readFileSync(resolve(appDirectory, "not-found.tsx"), "utf8");
    expect(source, "not-found.tsx must not declare robots metadata by hand").not.toMatch(/^\s*robots\s*:/m);
  });

  /*
    G2-030. The 404 used to be the auth shell -- no nav, no footer, and "Open your workspace" as
    the way out of a mistyped URL, offered to a visitor who has no account. The header and footer
    are the recovery; the assertion is on the chrome, because that is the part a redesign drops
    quietly.
  */
  it("renders the site chrome on the 404, not the auth shell", () => {
    const source = readFileSync(resolve(appDirectory, "not-found.tsx"), "utf8");
    expect(source).toContain("PublicSitePage");
    expect(source, "a sign-in wall is not a recovery destination for an anonymous visitor").not.toContain('"/workspace"');
    for (const href of ["/docs", "/pricing", "/trust", "/contact"]) {
      expect(source, `${href} is one of the recovery links`).toContain(`"${href}"`);
    }
  });

  /*
    G1-031. `WebSite` is the one node this graph could add honestly. The assertions that matter
    are that it is there, that the three nodes are one linked entity, and that no `potentialAction`
    came with it: a SearchAction declares a URL template a search engine may send a query to, and
    this site has none -- the documentation search is a client-side filter with no query in the
    address.
  */
  it("emits Organization, WebSite and SoftwareApplication as one linked graph", () => {
    const layout = readFileSync(resolve(appDirectory, "layout.tsx"), "utf8")
      // The comment above the graph names the schemas this file deliberately does not emit, so
      // a substring test over the raw source finds every one of them. Comments out, then read.
      .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ")
      .replace(/\/\*[\s\S]*?\*\//g, " ");
    expect(layout, "applicationCategory is a schema.org enumeration value, not a product name").toContain('applicationCategory: "BusinessApplication"');
    expect(layout).toContain('operatingSystem: "Web"');
    for (const [page, trail] of [["pricing", '{ name: "Pricing", path: "/pricing" }'], ["explore", '{ name: "Explore", path: "/explore" }'], ["benchmarks", '{ name: "Benchmarks", path: "/benchmarks" }']] as const) {
      expect(readFileSync(resolve(appDirectory, page, "page.tsx"), "utf8"), `/${page} carries its breadcrumb`).toContain(trail);
    }
    const guide = readFileSync(resolve(appDirectory, "../components/guide/guide-page.tsx"), "utf8");

    /*
      SEO audit P3-3. These retained routes sit outside the V34 registry, so they do not render
      RouteJsonLd and have to carry their own BreadcrumbList. Each trail names only a path the
      sitemap advertises (or, for a solution detail, its advertised parent).
    */
    const retainedTrails: ReadonlyArray<readonly [string, string]> = [
      ["app/api/page.tsx", '{ name: "API reference", path: "/api" }'],
      ["app/changelog/page.tsx", '{ name: "Changelog", path: "/changelog" }'],
      ["app/demo/page.tsx", '{ name: "Signed product path", path: "/demo" }'],
      ["app/docs/page.tsx", '{ name: "Documentation", path: "/docs" }'],
      ["app/evaluation/page.tsx", '{ name: "Evaluation", path: "/evaluation" }'],
      ["app/research/notes/page.tsx", '{ name: "Research notes", path: "/research/notes" }'],
      ["app/research/program/page.tsx", '{ name: "Research program", path: "/research/program" }'],
      ["app/sources/page.tsx", '{ name: "Sources", path: "/sources" }'],
      ["app/status/page.tsx", '{ name: "Service status", path: "/status" }'],
      ["app/trust/page.tsx", '{ name: "Trust Center", path: "/trust" }'],
      ["app/reproducibility/page.tsx", '{ name: "Reproducibility", path: "/reproducibility" }'],
      ["app/solutions/[slug]/page.tsx", '{ name: "Solutions", path: "/solutions" }'],
    ];
    for (const [file, step] of retainedTrails) {
      const source = readFileSync(resolve(import.meta.dirname, "..", file), "utf8");
      expect(source, `${file} imports no BreadcrumbJsonLd`).toContain("BreadcrumbJsonLd");
      expect(source, `${file} carries its breadcrumb step`).toContain(step);
    }
    expect(readFileSync(resolve(appDirectory, "solutions/[slug]/page.tsx"), "utf8")).toContain("{ name: solution.name, path: `/solutions/${slug}` }");
    expect(readFileSync(resolve(import.meta.dirname, "../components/public-proof-registry.tsx"), "utf8"), "/reproducibility's registry renders the breadcrumb prop").toMatch(/\{breadcrumb\}/);
    expect(guide, "/guide is top-level, not a Journal child").not.toContain('{ name: "Journal", path: "/journal" }');
    for (const type of ['"@type": "Organization"', '"@type": "WebSite"', '"@type": "SoftwareApplication"']) {
      expect(layout).toContain(type);
    }
    expect(layout, "the three nodes are one entity, linked by @id").toContain('"@id": "https://tavonel.com/#organization"');
    expect(layout, "the Organization logo is the 512px page seal, sized for search").toContain('"@type": "ImageObject"');
    expect(layout).toContain('addressCountry: "KR"');
    expect(layout, "legalName comes from the operator record, never a literal").toContain("legalName: legalOperator.businessName");
    expect(layout).toContain('url: "https://tavonel.com/brand/page-seal-v22-512.png"');
    expect(layout).toMatch(/width: 512,\s+height: 512/);
    /* sameAs names only profiles checked to exist (2026-12-25). A new one is checked first, then listed here. */
    expect([...layout.matchAll(/sameAs: \[([\s\S]*?)\]/g)].flatMap((m) => [...m[1].matchAll(/"(https:[^"]+)"/g)].map((u) => u[1]))).toEqual([
      "https://x.com/tavonel_",
      "https://www.threads.com/@tavonel_",
      "https://github.com/0ssol1620-byte/tavonel-saas-foundation",
      "https://www.npmjs.com/package/tavonel-mcp",
      "https://registry.modelcontextprotocol.io/v0.1/servers/com.tavonel%2Ftavonel/versions/latest",
    ]);
    expect(layout).toContain("featureList: [");
    expect(layout, "a SearchAction advertises a query endpoint this site does not have").not.toContain("potentialAction");
  });

  /*
    G1-046's `Dataset` half is refused rather than built, and the refusal is the assertion.

    `lib/structured-data.test.ts` bans the word across every JSON-LD emitter because a `Dataset`
    needs a `distribution` at an address and a `license`, and this deployment has neither for the
    `/explore` sample. This checks that the reason is still written where the next person to read
    the finding will look, instead of the guard being a bare refusal somebody deletes.
  */
  it("says why there is no Dataset helper, where the next reader will look", () => {
    const source = readFileSync(resolve(import.meta.dirname, "structured-data.ts"), "utf8");
    expect(source, "G1-046 has to be answered in the file that would carry the answer").toContain("G1-046");
    expect(source).toContain("license");
    expect(source).toContain("distribution");
  });
});

/*
  V34 (D33 §1.1, decision 6). Nine retired routes answer 308 at the platform. A sitemap or llms.txt
  entry for one of them asks a crawler to spend the visit twice, so each is in neither, and the
  route that replaced it is in both.
*/
describe("the nine retired sources", () => {
  const RETIRED: ReadonlyArray<readonly [string, string]> = [
    ["/product", "/platform"],
    ["/product/compiled-world", "/world"],
    ["/product/continuous-knowledge", "/changes"],
    ["/product/document-understanding", "/compiler"],
    ["/product/knowledge-compiler", "/journal/compiler"],
    ["/how-it-works", "/compiler"],
    ["/knowledge-compiler", "/journal/compiler"],
    ["/integrations", "/connect"],
    ["/resources", "/journal"],
  ];

  it.each(RETIRED)("%s is in neither the sitemap nor llms.txt, and %s is in both", (source, destination) => {
    expect(sitemapPaths, `${source} redirects and is in the sitemap`).not.toContain(source);
    expect(llmsPaths, `${source} redirects and is in llms.txt`).not.toContain(source);
    expect(sitemapPaths).toContain(destination);
    expect(llmsPaths).toContain(destination);
  });
});
