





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
import { DocsCopyButton } from "@/components/docs-copy-button";
import { DocsSnippet } from "@/components/docs-snippet";
import { KeylessTryIt } from "@/components/docs/keyless-try-it";
import { GuideMedia } from "@/components/guide/guide-media";
import { guideMediaBlock } from "@/lib/guide-content";
import { pathWithBreaks, withMarks } from "@/components/docs/marks";
import { CodeTokens } from "@/components/docs/code-tokens";
import { PageToc, tocEntries } from "@/components/docs/page-toc";
import { API_VERSION } from "@/lib/api-version";
import { readApiReference, type ReferenceEndpoint } from "@/lib/api-reference";
import { snippetFor, SNIPPET_LANGUAGES } from "@/lib/docs-endpoints";
import styles from "@/components/docs/api-reference.module.css";

/*
  BA-184 retired this route to a 308, because what stood here was a stub: a hero, four one-line
  tiles, one curl command and two buttons, linked from the primary nav, the footer and
  /developers as "API reference". Growing a stub into a second reference would have produced two
  things to keep in step with one contract, so it was retired instead.

  G3-004 and G3-008 are the other half of that argument, and they change the answer. The
  objection was never "a reference page is wrong" -- it was "a hand-written second reference is
  wrong". This page is generated: every operation, parameter, schema, example and error code
  below is read out of /api/openapi in the same process, through the same route handler
  `lib/docs-endpoints.ts` already calls. There is no second copy to go stale, and
  `lib/openapi-completeness.test.ts` fails the build if the contract stops carrying what this
  page renders.

  Why not Scalar, Redoc or Stoplight: each is a dependency measured in hundreds of kilobytes of
  client JavaScript for a page whose content is static, and the script budget is a measurement
  rather than a number to raise. Plain React over the parsed JSON renders on the server, ships
  almost nothing, and inherits the site's own type and colour instead of arriving with its own.

  The try-it is deliberately small: the three routes that take no key. A console that asks a
  reader to paste a live credential into a public page is a credential-handling surface, and
  building one to demonstrate an API is a poor trade. These three prove the thing an evaluator
  actually wants proven -- that the deployment answers, and what it says about itself.
*/

export const viewport = routeViewport("/api");

export const metadata: Metadata = {
  title: "API reference — TAVONEL",
  description: "Every operation in the TAVONEL API, generated from the published OpenAPI contract: parameters, request and response schemas, examples and its error codes.",
  alternates: { canonical: "/api" },
  openGraph: { url: "/api", type: "website", siteName: "TAVONEL" },
};

const LANGUAGE_LABELS = { curl: "cURL", python: "Python", typescript: "TypeScript" } as const;

function Operation({ endpoint }: { endpoint: ReferenceEndpoint }) {
  return (
    <article className={styles.operation} id={endpoint.operationId}>
      <header className={styles.signature}>
        <b data-method={endpoint.method}>{endpoint.method}</b>
        <code>{pathWithBreaks(endpoint.path)}</code>
        {endpoint.scope
          ? <em>Scope <code>{endpoint.scope}</code></em>
          : <em>{endpoint.auth === "session" ? "Browser session only" : "No key required"}</em>}
      </header>
      <h3 className={styles.summary}>{endpoint.summary}</h3>
      {endpoint.description ? <p className={styles.prose}>{withMarks(endpoint.description)}</p> : null}

      <details className={styles.operationDetails}>
        <summary aria-label={`Details for ${endpoint.method} ${endpoint.path}`}>
          Parameters, request and responses
          <span>{endpoint.responses.map(response => response.status).join(" · ")}</span>
        </summary>
        <div>
      {endpoint.parameters.length > 0 ? (
        <>
          <p className={styles.label}>Parameters</p>
          <div className="table-scroll">
          <table className="docs-table">
            <thead><tr><th>Name</th><th>In</th><th>Required</th><th>Shape</th></tr></thead>
            <tbody>
              {endpoint.parameters.map((parameter) => (
                <tr key={`${parameter.in}-${parameter.name}`}>
                  <td data-label="Name"><code>{parameter.name}</code></td>
                  <td data-label="In">{parameter.in}</td>
                  <td data-label="Required">{parameter.required ? "yes" : "no"}</td>
                  <td data-label="Shape">
                    <code>{parameter.shape}</code>
                    {parameter.description ? <> {withMarks(parameter.description)}</> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </>
      ) : null}

      {/*
        pages-24. The reference stays one page; the examples stop being unskippable.

        All 33 operations rendered every request snippet in three languages and every response
        body open at once: 81,960px tall at 1440, 100,576 CSS px at 412 -- about 110 phone screens
        -- 282 `<pre>` blocks and 7,161 DOM nodes, all painted, with the in-page index as the only
        way through. What a reader scans is the signature, the summary, the parameters and the
        status codes; the payloads are what they open when they have found the operation they
        came for. So the reference content stays in place and visible, and only the examples go
        behind a disclosure.

        The `id` stays on the `<article>`, not inside a `<details>`: an index link lands on the
        operation's own header, which is never collapsed, so every anchor still arrives somewhere
        legible whatever the browser does with a fragment inside a closed disclosure.
      */}
      <details className={styles.examples}>
        <summary className={styles.label}>Request</summary>
        <DocsSnippet
          snippets={SNIPPET_LANGUAGES.map((language) => ({
            language,
            label: LANGUAGE_LABELS[language],
            body: snippetFor(endpoint, language),
          }))}
        />
      </details>

      <p className={styles.label}>Responses</p>
      {endpoint.responses.map((response) => (
        <div className={styles.response} key={response.status}>
          <p className={styles.status}>
            <code data-kind={response.status.startsWith("2") ? "ok" : "error"}>{response.status}</code>
            <span>{withMarks(response.description)}</span>
          </p>
          {response.codes.length > 0 ? (
            <p className={styles.codes}>
              {response.codes.map((code) => <code key={code}>{code}</code>)}
            </p>
          ) : null}
          {response.example ? (
            <details className={styles.examples}>
              <summary className={styles.label}>Example response</summary>
              <figure className="docs-code">
                {/* The caption names the status rather than repeating the summary above it. */}
                <figcaption><span>{response.status}</span><DocsCopyButton value={response.example} /></figcaption>
                <pre tabIndex={0} role="group" aria-label={`Example ${response.status} response`}><code><CodeTokens body={response.example} /></code></pre>
              </figure>
            </details>
          ) : null}
          {response.bestEffort ? (
            <p className="fine">
              This schema names the fields a caller can rely on and is not closed. The handler
              composes the payload from a store row the contract does not own, so listing every
              field here would be transcribing a shape that can move — it is marked{" "}
              <code>x-tavonel-status: best-effort</code> in the document rather than closed on
              fields nobody verified.
            </p>
          ) : null}
        </div>
      ))}
        </div>
      </details>
    </article>
  );
}

export default async function ApiReferencePage() {
  const reference = await readApiReference();

  /*
    BQ-100 / BQ-101. The group list is the page's navigation, and the groups get their ids from the same list:
    the "heading ids and a generated TOC" half of BQ-101. WO-UI-G moved it from beside the H1 to the side rail.
  */
  const groups = tocEntries(reference.groups.map((group) => group.name));

  return (
    <PublicPageShell template="T3" path="/api">
      <BreadcrumbJsonLd trail={[{ name: "API reference", path: "/api" }]} />
      {/*
        WO-UI-G (founder 2026-11-30: the title sat on top of the operation rows, "it is the old template").

        The root cause was the composition this page borrowed, not a stray rule. `.body` is the
        two-column editorial grid (a 480px title rail beside a reading column), and `app/tavonel.css`
        pins `.body > .stack:first-child` -- the H1 and its "On this page" card -- `position: sticky` from
        1321px, so a title column built to stay on screen beside one argument followed the reader down
        fifteen thousand pixels of operations that this page then laid across BOTH columns (`.full`,
        `grid-column: 1 / -1`): the 52px H1 and the contents card were drawn over the operation index,
        the signatures and the Copy buttons, at every scroll position but the first. The two ideas cannot
        share a grid, so the page no longer uses it.

        It is the V34 reference layout (components/v34/ui/article-layout.module.css): one container, the
        H1 and the lede above, then a sticky side rail and the reference beside it. The rail is the group
        list, a native disclosure below 1100px and the sticky rail from it, and the reference spends the
        rest of the width. Nothing sticks inside the reference.
      */}
      <section className={`scene doc docs-reading-surface ${styles.page}`}><div className={styles.shell}>
        <header className={styles.head}>
          <h1 className="document-title">Every operation, from the contract itself.</h1>
          <p className="lede">
            {reference.operationCount} operations in {reference.groups.length} groups, rendered
            from the OpenAPI document TAVONEL serves at{" "}
            <a href="/api/openapi">/api/openapi</a>. Nothing here is written beside the contract:
            if an operation is on this page, the contract publishes it, and a build where the two
            disagree does not ship.
          </p>
        </header>
        <div className={styles.layout}>
          {/*
            BQ-100 / BQ-101. The group list is the navigation, and the groups get their ids from the same list
            (`groups`), which is the "heading ids and a generated TOC" half of BQ-101. The per-operation index
            below stays in the reference: it is one entry per operation and needs the width.
          */}
          <details className={styles.rail} data-sticky-allowed="">
            <summary className={styles.railSummary}>On this page</summary>
            <PageToc entries={groups} />
          </details>
          <div className={styles.main}>
            <p className="fine">
              Base URL <code>{reference.server}</code>. The compile routes,{" "}
              <code>/export/trust</code> and <code>/developer/keys</code> carry their own,{" "}
              <code>{reference.unversionedServer}</code>, declared per path in the document so a
              generated client resolves each operation against the right one. Send a key as{" "}
              <code>Authorization: Bearer tvnl_live_…</code>; keys are created in the workspace
              under Developers and the plaintext is shown once. Activation and rollback are absent
              from this page because they are absent from the contract — they are browser-session
              decisions, and no scope grants them.
            </p>

            {/* The guide recording of the try-it below and the same reads from a terminal (/guide, §4b). */}
            <div className={styles.recording}><GuideMedia block={guideMediaBlock("guide-3-api")} language="en" /></div>

            <KeylessTryIt />

            <nav className={styles.index} aria-label="Operations by group">
              {reference.groups.map((group) => (
                <div key={group.name}>
                  <p className={styles.groupName}>{group.name}</p>
                  <ul>
                    {group.endpoints.map((endpoint) => (
                      <li key={endpoint.operationId}>
                        <a className={styles.indexLink} href={`#${endpoint.operationId}`}>
                          <b data-method={endpoint.method}>{endpoint.method}</b>
                          <span>{endpoint.summary}</span>
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </nav>

            {reference.groups.map((group, index) => (
              <div className={styles.group} key={group.name}>
                <h2 id={groups[index].id}>{group.name}</h2>
                <p className={styles.prose}>{group.description}</p>
                {group.endpoints.map((endpoint) => (
                  <Operation endpoint={endpoint} key={endpoint.operationId} />
                ))}
              </div>
            ))}

            <h2>Error codes</h2>
            <p className={styles.prose}>
              Every failure carries a stable machine code alongside the status. Branch on the code:
              the status says what kind of problem it is, and the code says which one. Each response
              above names the codes it can carry; the full catalogue, with what to do about every
              one of them, is on <Link href={"/docs/errors" as Route}>the Errors page</Link> and in
              the contract under <code>x-tavonel-error-catalogue</code>.
            </p>

            <p className="fine">
              Concepts, worked flows and the quickstart are in{" "}
              <Link href="/docs">the documentation</Link>; this page is the operation-by-operation
              reference. API version {API_VERSION} · support window and deprecation policy on{" "}
              <Link href={"/docs/changelog" as Route}>Versioning and changes</Link>.
            </p>
          </div>
        </div>
      </div></section>
    </PublicPageShell>
  );
}
