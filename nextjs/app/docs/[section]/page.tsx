





import "@/app/tavonel-public.css";
import "@/app/tavonel-docs.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import { NOT_FOUND_METADATA } from "@/lib/not-found-metadata";
import Link from "next/link";
import type { Route } from "next";
import { notFound } from "next/navigation";
import { PublicPageShell } from "@/components/public-page-shell";
import BreadcrumbJsonLd, { DocBreadcrumb } from "@/components/breadcrumb-json-ld";
import { DocsCopyButton } from "@/components/docs-copy-button";
import { worldRuleDownloadHref } from "@/lib/connect/world-rules";
import { DocsSnippet } from "@/components/docs-snippet";
import { pathWithBreaks, withMarks } from "@/components/docs/marks";
import { CodeTokens } from "@/components/docs/code-tokens";
import {
  DOCS_REVIEWED,
  DOCS_SECTIONS,
  DOCS_VERSION,
  findDocsSection,
  formatReviewDate,
  type DocsBlock,
} from "@/lib/docs-content";
import { readDocsEndpoints, snippetFor, SNIPPET_LANGUAGES, type DocsEndpoint } from "@/lib/docs-endpoints";
import { WorldLifecycle } from "@/components/docs/world-lifecycle";
import { KeylessTryIt } from "@/components/docs/keyless-try-it";
import { GuideMedia } from "@/components/guide/guide-media";
import { guideMediaBlock, type GuideVideo } from "@/lib/guide-content";
import { DocsToc } from "@/components/docs/docs-toc";
import { DocsTableFilter } from "@/components/docs/docs-table-filter";
import { PageToc, slugify, tocEntries } from "@/components/docs/page-toc";
import layout from "@/components/docs/docs-toc.module.css";

export const viewport = routeViewport("/docs/*");

export function generateStaticParams() {
  return DOCS_SECTIONS.map((section) => ({ section: section.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ section: string }> }): Promise<Metadata> {
  const { section } = await params;
  const entry = findDocsSection(section);
  // An unknown slug 404s in the page; the head says the same rather than inheriting the root layout's.
  if (!entry) return NOT_FOUND_METADATA;
  return {
    title: `${entry.title} — TAVONEL`,
    description: entry.summary,
    ...entry.preview,
    alternates: { canonical: `/docs/${section}` },
    openGraph: { ...entry.preview, url: `/docs/${section}`, type: "website", siteName: "TAVONEL" },
  };
}


function CodeBlock({ label, body, id, download }: { label: string; body: string; id?: string; download?: string }) {
  return (
    <figure className="docs-code" id={id} data-download={download ? "" : undefined}>
      <figcaption>
        <span>{label}</span>
        {/* BQ-137: named by what it copies, so eight blocks are not eight identical "Copy"s. */}
        {download ? (
          <span className="docs-code-actions">
            <a className="docs-copy" href={worldRuleDownloadHref(body)} download={download} aria-label={`Download ${download}`}>Download</a>
            <DocsCopyButton value={body} label={`Copy ${label.toLowerCase()}`} />
          </span>
        ) : <DocsCopyButton value={body} label={`Copy ${label.toLowerCase()}`} />}
      </figcaption>
      {/*
        BQ-103: the block scrolls sideways, so it is focusable and named. A scroll container with
        no focusable child cannot be reached from a keyboard at all, let alone scrolled.
      */}
      <pre tabIndex={0} role="group" aria-label={label}><code>{download ? body : <CodeTokens body={body} />}</code></pre>
    </figure>
  );
}

/* The names people call them, rather than the identifiers the generator uses. */
const LANGUAGE_LABELS = { curl: "cURL", python: "Python", typescript: "TypeScript" } as const;

function Endpoint({ endpoint, id }: { endpoint: DocsEndpoint; id?: string }) {
  return (
    <article className="docs-endpoint" id={id}>
      <header>
        <b data-method={endpoint.method}>{endpoint.method}</b>
        <code>{pathWithBreaks(endpoint.path)}</code>
        {/*
          BA-216. The scope used to render as a bare em after the path -- `collections:read`
          with nothing saying what it was, which a reader either already knew or could not guess.
        */}
        {endpoint.scope ? <em>Scope <code>{endpoint.scope}</code></em> : null}
      </header>
      {endpoint.description ? <p>{endpoint.description}</p> : null}
      <DocsSnippet
        snippets={SNIPPET_LANGUAGES.map((language) => ({
          language,
          label: LANGUAGE_LABELS[language],
          body: snippetFor(endpoint, language),
        }))}
      />
      {endpoint.requestExample ? <CodeBlock label="Request body" body={endpoint.requestExample} /> : null}
      <div className="table-scroll">
      <table className="docs-table">
        <thead><tr><th data-nowrap="">Status</th><th>Response</th></tr></thead>
        <tbody>
          {endpoint.responses.map((response) => (
            <tr key={response.status}>
              <td data-label="Status" data-nowrap=""><code>{response.status}</code></td>
              <td data-label="Response">{withMarks(response.description)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </article>
  );
}

/*
  The blocks a reader can jump to (BA-201).

  Headings, and only headings. This used to fall back to code captions and endpoint signatures,
  because those were the only labelled blocks the data had -- so "On this page" on the quickstart
  read "Steps 1 to 4 — bash / Steps 1 to 4 — Python / Steps 1 to 4 — TypeScript", six entries
  that named no concept at all. The section data carries real subheadings now
  (`{ kind: "heading" }`), and they are what the rail lists.

  Code blocks and endpoints keep no anchor of their own: each one sits under the heading that
  introduces it, which is the destination a reader wants anyway.
*/
/*
  The guide recording that walks a section on the live site (ENABLEMENT-GAP-2026-10-17 §4b): the
  keyless API and CLI calls under the quickstart's try-it, the MCP bridge as far as it goes
  without a key at the top of the MCP page. The same player and files as /guide.
*/
const SECTION_RECORDINGS: Partial<Record<string, GuideVideo>> = { quickstart: "guide-3-api", mcp: "guide-2-mcp" };

function headingLabel(block: DocsBlock): string | null {
  return block.kind === "heading" ? block.text : null;
}

function Block({ block, endpoints, id }: { block: DocsBlock; endpoints: Map<string, DocsEndpoint>; id?: string }) {
  switch (block.kind) {
    case "heading":
      return <h2 id={id}>{block.text}</h2>;
    case "prose":
      return <p>{withMarks(block.text)}</p>;
    case "note":
      /*
        BA-217. The accent bar was doing two opposite jobs across the site -- real guidance here,
        and "this section has not been run" on every cookbook. The cookbook use is gone
        (BA-178); the label is what keeps this one legible without relying on the colour.
      */
      return <p className="docs-note"><strong>Note</strong> {withMarks(block.text)}</p>;
    case "steps":
      return <ol className="docs-steps">{block.items.map((item) => <li key={item}>{item}</li>)}</ol>;
    case "code":
      return <CodeBlock label={block.label} body={block.body} id={id} download={block.download} />;
    case "snippets":
      // One figure with a tab per language, the same control the endpoint blocks use.
      return <DocsSnippet snippets={block.items.map((item) => ({ ...item }))} />;
    case "table-filter":
      return <DocsTableFilter label={block.label} />;
    case "table": {
      const table = (
          <div className="table-scroll">
          <table className="docs-table">
            <thead><tr>{block.head.map((cell, index) => <th key={cell} data-nowrap={block.nowrapCols?.includes(index) ? "" : undefined}>{cell}</th>)}</tr></thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                /*
                  BQ-102. A row that carries a stable identifier in its first cell gets that
                  identifier as an anchor, so one error code is a linkable address. `slugify`
                  is the documentation's own, the same function the heading anchors use.

                  The key is the position, not the row text: a key is serialized into the
                  RSC flight payload, so keying by the joined row shipped the whole error
                  catalogue a second time inside the flight data on /docs/errors. Rows are
                  static server-rendered content; nothing reorders them client-side.
                */
                <tr
                  key={rowIndex}
                  id={block.rowAnchors ? slugify(row[0] ?? "") || undefined : undefined}
                >
                  {row.map((cell, index) => (
                    <td key={index} data-label={block.head[index]} data-nowrap={block.nowrapCols?.includes(index) ? "" : undefined}>{withMarks(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
      );
      // Rows stay server-rendered inside the closed disclosure, so every code is in the HTML.
      return block.collapsible ? (
        <details className="docs-code-group" data-code-group="">
          <summary>{block.collapsible}: {block.rows.length} codes</summary>
          {table}
        </details>
      ) : table;
    }
    case "diagram":
      return (
        <div className="stack">
          <WorldLifecycle />
          <p className="fine">{block.caption}</p>
        </div>
      );
    case "endpoint": {
      const endpoint = endpoints.get(block.operationId);
      /*
        A named operation that is not in the published contract renders nothing rather than a
        placeholder. `lib/docs-content.test.ts` fails on the same condition, so this branch is
        the runtime half of a check that is meant to be caught before deploy -- it exists so a
        stale name is an absent block, never an invented endpoint.
      */
      return endpoint ? <Endpoint endpoint={endpoint} id={id} /> : null;
    }
  }
}

export default async function DocsSectionPage({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  const entry = findDocsSection(section);
  if (!entry) notFound();

  const endpoints = await readDocsEndpoints();
  /*
    Ids by position, so a block's anchor does not depend on how many unlabelled paragraphs sit
    above it. `tocEntries` owns the slug and the duplicate suffix; the map is only the join back
    to the block that carries the id.
  */
  const labelled = entry.blocks
    .map((block, position) => ({ position, label: headingLabel(block) }))
    .filter((item): item is { position: number; label: string } => item.label !== null);
  const toc = tocEntries(labelled.map((item) => item.label));
  const anchorIds = new Map(labelled.map((item, order) => [item.position, toc[order]!.id]));
  // One trail, read by the crawler and by the reader. See `DocBreadcrumb`.
  const trail = [{ name: "Documentation", path: "/docs" }, { name: entry.title, path: `/docs/${section}` }];
  const index = DOCS_SECTIONS.findIndex((item) => item.slug === section);
  const previous = DOCS_SECTIONS[index - 1];
  const next = DOCS_SECTIONS[index + 1];
  const recording = SECTION_RECORDINGS[section];

  return (
    <PublicPageShell template="T3" path={`/docs/${section}`}>
      <BreadcrumbJsonLd trail={trail} />
      <section className="scene doc docs-reading-surface"><div className="shell">
        {/*
          B-09 (UX-PLAN-2026-10-17 §5.3 R1; delegated decision 2, 2026-10-19). The title row is the
          page's first block, full width above the chapter rail and the reading column, so the H1 is
          first in DOM and reading order at every width and stands on the container edge with the
          header wordmark. From 1080px it used to sit in the reading column beside the rail, 263px in
          from the wordmark at 1440. The rail keeps its place at the container edge, under the title.
        */}
        <div className={`stack ${layout.heading}`}>
          <DocBreadcrumb trail={trail} />
          <h1 className="document-title">{entry.title}</h1>
        </div>
        <div className={layout.layout}>
        <DocsToc current={section} />
        <div className="body">
          <div className="stack">
            <div className={`stack docs-body ${layout.readingLayout}`} data-docs-section={section}>
              <p className="lede">{entry.lede ?? entry.summary}</p>
              {/* WO-UI-G. A native disclosure, closed: on a phone the page opens on its first paragraph rather than
                  on a card of links, and from 1280px the same list is the sticky side rail (docs-toc.module.css). */}
              {toc.length >= 3 ? (
                <details className={layout.localIndex} data-sticky-allowed="">
                  <summary className={layout.localSummary}>On this page</summary>
                  <PageToc entries={toc} />
                </details>
              ) : null}
              <div className={`stack ${layout.articleContent}`}>
                {/*
                  EN-4. The quickstart opens on the one result a reader can get today, with no
                  key, above the note that says why the seven steps below wait for intake.
                */}
                {section === "quickstart" ? <KeylessTryIt /> : null}
                {recording ? <GuideMedia block={guideMediaBlock(recording)} language="en" /> : null}
                {entry.blocks.map((block, position) => (
                  <Block key={position} block={block} endpoints={endpoints} id={anchorIds.get(position)} />
                ))}
              </div>
            </div>
            {/*
              BQ-137 / BQ-134. The pager was two 10px mono links with an arrow glyph pasted into
              the label, and an empty `<span>` on whichever side had no neighbour -- an element
              with no content and no name, there only to hold `justify-content: space-between`
              apart. It renders the links it has; a lone "next" is pushed right by CSS, and each
              one says which direction it goes in words rather than in a character.
            */}
            <nav className="docs-pager" aria-label="Documentation sections">
              {previous ? (
                <Link href={`/docs/${previous.slug}` as Route}>Previous: {previous.title}</Link>
              ) : null}
              {next ? <Link href={`/docs/${next.slug}` as Route}>Next: {next.title}</Link> : null}
            </nav>
            <p className="fine">
              API version {DOCS_VERSION} · reviewed {formatReviewDate(DOCS_REVIEWED)}
            </p>
            {/*
              BQ-137. The way to tell us a page is wrong, on its own line.

              It was the third item in a middot-separated meta row, after the API version and
              the review date -- so the one element on the page that asks the reader for
              something was formatted as a footnote about the page's edition. Feedback goes to
              an address that exists and is read; a form posting to an endpoint nobody had
              built would look like feedback and be a hole in the floor.

              BA-221: the label asked "Something wrong on this page?", which opens by assuming
              the page is wrong. It is the same mailto, phrased as an action.
            */}
            <p className="fine">
              Something here out of date or wrong?{" "}
              <a href={`mailto:support@tavonel.com?subject=${encodeURIComponent(`Docs feedback: ${entry.title}`)}`}>
                Report an issue with this page
              </a>
              .
            </p>
          </div>
        </div>
      </div></div></section>
    </PublicPageShell>
  );
}
