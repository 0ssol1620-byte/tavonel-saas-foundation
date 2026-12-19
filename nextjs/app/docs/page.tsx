





import "@/app/tavonel-public.css";
import "@/app/tavonel-docs.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import Link from "next/link";
import type { Route } from "next";
import { PublicPageShell } from "@/components/public-page-shell";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { DocsSearch } from "@/components/docs-search";
import { PageToc, tocEntries } from "@/components/docs/page-toc";
import { DOCS_GROUPS, DOCS_REVIEWED, DOCS_SECTIONS, DOCS_VERSION, findDocsSection, formatReviewDate } from "@/lib/docs-content";

/*
  The two sections a reader almost always wants first (BA-218).

  Twenty-two index rows in one full-width column, every one of them the same box with the same
  13px title and the same one-line summary, meant Quickstart and Changelog had identical weight.
  These two are promoted above the groups -- they are also still in their own group below, because
  the index is the index -- and they are read from the section data rather than written again here,
  so a retitled section cannot disagree with its own feature card.
*/
const FEATURED = ["quickstart", "use-with-ai"] as const;

export const viewport = routeViewport("/docs");

export const metadata: Metadata = {
  title: "Documentation: from sources to a Compiled World — TAVONEL",
  description: "Quickstart, concepts, the API contract, error codes and limits. Upload or connect sources, follow the compile, then read the World and the evidence under it.",
  alternates: { canonical: "/docs" },
  openGraph: { url: "/docs", type: "website", siteName: "TAVONEL" },
};

/*
  A documentation hub, replacing a page about documentation.

  What was here was four steps and two buttons -- accurate, and not something a developer with
  a key could work from. Masterplan 13.6 lists the information architecture; this is that list,
  with every section reachable and every number on it imported from the code that enforces it.
*/
export default function DocsPage() {
  /*
    BQ-100. The Docs hub pairs its introduction and featured starting points with the full index.

    Those are the two layout children of the body: a useful introduction beside the index, rather
    than a title stranded in a tall, empty rail. The index begins with its jump links and continues
    into the same grouped links, so the full-page navigation remains visible on desktop. At phone
    widths the columns collapse in source order: introduction and featured sections, then jump
    links and the complete index.
  */
  const groups = tocEntries(DOCS_GROUPS);

  return (
    <PublicPageShell template="T3" path="/docs">
      <BreadcrumbJsonLd trail={[{ name: "Documentation", path: "/docs" }]} />
      <section className="scene doc docs-reading-surface docs-hub"><div className="shell"><div className="body docs-hub-body">
        <div className="stack docs-hub-intro">
          <h1 className="document-title">From sources to a Compiled World.</h1>
          <p className="lede">
            Upload or connect sources, confirm the preflight boundary, follow the compile as it runs
            on our servers, then read the World and the evidence under every object.
          </p>
          <DocsSearch />
          <div className="tiles">
            {FEATURED.map((slug) => {
              const section = findDocsSection(slug);
              // Fail closed rather than render an empty card: a renamed slug is a build failure.
              if (!section) throw new Error(`/docs features ${slug}, which is not a section`);
              return (
                <article className="tile" key={slug}>
                  <h2><Link href={`/docs/${section.slug}` as Route}>{section.title}</Link></h2>
                  <p>{section.summary}</p>
                </article>
              );
            })}
            {/*
              EN-0. The task guides, beside the two starting points: one piece of work start to
              finish, where the sections above are the reference. One link to their index; a
              draft record is linked from nowhere on this page. Not prefetched, like the guide tile
              beside it: prefetching the route in this first viewport added 2,943 script bytes and
              took /docs over the 200,000-byte ratchet (review B-1).
            */}
            <article className="tile">
              <h2><Link href={"/cookbooks" as Route} prefetch={false}>Cookbooks</Link></h2>
              <p>Task guides that take one piece of work through the product, each published ahead of a recorded run.</p>
            </article>
            {/* EN-1. The product guide: the screens a reader can use today. Not prefetched: this tile is in the first viewport and prefetching the route added 3,065 script bytes to /docs. */}
            <article className="tile">
              <h2><Link href={"/guide" as Route} prefetch={false}>Product guide</Link></h2>
              <p>How to use what TAVONEL offers today, screen by screen, and where each screen stops.</p>
            </article>
          </div>
        </div>
        <div className="stack docs-hub-index">
          <PageToc entries={groups} />
          <div className="docs-groups">
            {groups.map(({ id, label: group }) => (
              <div className="stack" key={group}>
                <h2 id={id}>{group}</h2>
                <ul className="docs-index">
                  {DOCS_SECTIONS.filter((section) => section.group === group).map((section) => (
                    <li key={section.slug}>
                      <Link href={`/docs/${section.slug}` as Route}>
                        <strong>{section.title}</strong>
                        <span>{section.summary}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <p className="fine">
            API version {DOCS_VERSION} · documentation reviewed {formatReviewDate(DOCS_REVIEWED)} ·{" "}
            <a href="/api/openapi">OpenAPI contract</a> ·{" "}
            {/*
              BQ-137. The file said its own name and nothing else.

              "llms.txt" in a row of meta is a filename with no reader: the people who know
              the convention do not need the link, and everybody else sees a broken-looking
              token beside a version number. The link says what is on the other end; the
              filename stays in it, because that is what somebody looking for the convention
              is scanning for.
            */}
            <a href="/llms.txt">Site index for AI agents (llms.txt)</a>
          </p>
          {/*
            §22: this page's next action is "run the first flow", not "open a page".

            "Open your workspace" is where the reader ends up anyway and says nothing about what
            to do once there. The quickstart is the flow this hub exists to start, and
            /developers answers the other question a reader arrives with — which of the three
            access paths they want, before they follow any of them.
          */}
          <div className="actions">
            <Link className="btn" href={"/docs/quickstart" as Route}>Run the quickstart</Link>
            {/*
              BA-199: "Choose an access path" read like the name of the destination, so
              /developers had three names across the site. This one describes what the page does.
              BA-184: the third action pointed at /api, a four-tile stub that this site linked to
              as its "API reference" while the reference itself is these twenty-two sections.
            */}
            <Link className="btn ghost" href={"/developers" as Route}>Compare access paths</Link>
          </div>
        </div>
      </div></div></section>
    </PublicPageShell>
  );
}
