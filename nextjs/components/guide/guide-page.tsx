/*
  First, on purpose: import order is stylesheet order, and the player's stylesheet leading the
  guide's list is one of the two facts that keep Next's CSS chunking where main has it (the other
  is where components/api-try-it.tsx lives; see there). Measured on PR #159: without them /explore,
  which uses neither, loaded nine stylesheets instead of seven and its Lighthouse LCP went from
  about 2,750 ms to 3,095 ms, over the 3,000 ms budget.
*/
import { GuideMedia } from "./guide-media";
import { GuideTocSpy } from "./guide-toc-spy";
import Link from "next/link";
import type { Route } from "next";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { CodeTokens } from "@/components/docs/code-tokens";
import { DocsCopyButton } from "@/components/docs-copy-button";
import { withMarks } from "@/components/docs/marks";
import layout from "@/components/docs/docs-toc.module.css";
import { PublicSitePage } from "@/components/public-site-chrome";
import { formatReviewDate } from "@/lib/docs-content";
import { remoteMcpEnabled } from "@/lib/remote-mcp";
import {
  GUIDE,
  GUIDE_REVIEWED,
  GUIDE_UI,
  guideChapterApiKey,
  QUICKSTART_BEFORE_AFTER,
  QUICKSTART_FLOW,
  QUICKSTART_LOCAL,
  QUICKSTART_PROMPTS,
  QUICKSTART_REMOTE,
  QUICKSTART_STANDING,
  type QuickstartSnippet,
  type GuideBlock,
  type GuideChapter,
  type GuideLanguage,
} from "@/lib/guide-content";
import styles from "./guide.module.css";

/*
  /guide (EN-1). The docs reading surface -- the same `.docs-reading-surface`
  scene, the same chapter rail and article columns from `docs-toc.module.css`, the same block
  classes `app/docs/[section]/page.tsx` renders -- with the guide's chapters in place of a docs
  section. One page per language with a fragment per chapter, not fourteen routes.

  The rail is the docs rail's two-copies pattern (a `<nav>` that CSS shows from 1080px, a closed
  `<details>` below it), and the recordings are native `<video>`. The one client module of its own,
  `guide-toc-spy.tsx` (no stylesheet), marks the chapter being read.
*/

/* -------------------------------------------------------------------------------- blocks */

/* The docs renderer's markup for the kinds the guide uses (`app/docs/[section]/page.tsx`). */
function Block({ block, language }: { block: GuideBlock; language: GuideLanguage }) {
  switch (block.kind) {
    case "prose":
      return <p>{withMarks(block.text)}</p>;
    case "note":
      return <p className="docs-note"><strong>{language === "ko" ? "참고" : "Note"}</strong> {withMarks(block.text)}</p>;
    case "steps":
      return <ol className="docs-steps">{block.items.map((item) => <li key={item}>{withMarks(item)}</li>)}</ol>;
    case "code":
      return (
        <figure className="docs-code">
          <figcaption><span>{block.label}</span><DocsCopyButton value={block.body} label="Copy" /></figcaption>
          <pre tabIndex={0} role="group" aria-label={block.label}><code><CodeTokens body={block.body} /></code></pre>
        </figure>
      );
    case "table":
      return (
        <div className="table-scroll">
          <table className="docs-table">
            <thead><tr>{block.head.map((cell) => <th key={cell}>{cell}</th>)}</tr></thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => <td key={index} data-label={block.head[index]}>{withMarks(cell)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "media":
      return <GuideMedia block={block} language={language} />;
  }
}

/*
  A chapter link. On /ko/guide a link to a page that has no Korean version says so, the way the
  /ko pages already do ("공개 World 확인 (영문)", `hrefLang="en"`); a file or a mail address is not
  a page in a language, so it carries neither.
*/
function ChapterLink({ link, language }: { link: GuideChapter["links"][number]; language: GuideLanguage }) {
  if (link.href.startsWith("mailto:")) return <a href={link.href}>{link.label}</a>;
  const path = link.href.split(/[?#]/)[0]!;
  const isFile = /\.[a-z0-9]+$/i.test(path);
  const english = language === "ko" && !isFile && !(path === "/ko" || path.startsWith("/ko/"));
  return (
    <Link href={link.href as Route} hrefLang={english ? "en" : undefined} prefetch={false}>
      {link.label}{english ? GUIDE_UI.ko.englishOnly : ""}
    </Link>
  );
}

function reviewDate(language: GuideLanguage): string {
  if (language === "en") return formatReviewDate(GUIDE_REVIEWED);
  const [year, month, day] = GUIDE_REVIEWED.split("-").map(Number);
  return `${year}년 ${month}월 ${day}일`;
}

/* The 5-minute start at the top of /guide. The words and figures are in `lib/guide-content.ts`. */

function Snippet({ host, label, body, open }: QuickstartSnippet & { open: boolean }) {
  return (
    <details className={styles.host} open={open}>
      <summary>{host}</summary>
      <figure className="docs-code">
        <figcaption>
          <span>{label}</span>
          <DocsCopyButton value={body} label={`Copy ${host}`} />
        </figcaption>
        <pre tabIndex={0} role="group" aria-label={`${host}: ${label}`}><code><CodeTokens body={body} /></code></pre>
      </figure>
    </details>
  );
}

export function GuideQuickstart({ remote }: { remote: boolean }) {
  return (
    // A div, not a <section>: every <section id> on this page is a chapter and carries an API-key marker.
    <div id="quick-start" role="region" className={`stack ${styles.chapter}`} aria-labelledby="quick-start-heading">
      <h2 id="quick-start-heading">5-minute start</h2>
      <p>Connect your AI client to a World you already have, then ask it for sources. Building a World from your own files takes longer; the steps are below.</p>
      <p className="docs-note">
        <strong>No World yet?</strong> The connection reads only your workspace&apos;s active Worlds. Try the public sample in the browser at{" "}
        <Link href="/explore" prefetch={false}>/explore</Link>, with no account.
      </p>

      <h3>1. Connect with a local server</h3>
      <p>
        You need Node 20 or newer and an API key from Workspace › Developers. Choose <strong>Use MCP read-only scopes</strong> when you create it.
        Paste your client&apos;s block, replace the placeholder or set TAVONEL_API_KEY in your environment, and restart the client.
      </p>
      {QUICKSTART_LOCAL.map((snippet, index) => <Snippet key={snippet.host} {...snippet} open={index === 0} />)}
      <p className="fine">On native Windows, if npx does not start, set the command to cmd and put /c and npx first in args.</p>

      {remote ? (
        <>
          <h3>Or connect by URL with OAuth</h3>
          <p>
            No key and nothing to install. It needs an owner or admin of a workspace that may connect, and at least one active World; who may connect is on{" "}
            <Link href="/docs/mcp" prefetch={false}>/docs/mcp</Link>. These follow each client&apos;s documentation, so treat your first request as the test.
          </p>
          {QUICKSTART_REMOTE.map((snippet) => <Snippet key={snippet.host} {...snippet} open={false} />)}
        </>
      ) : null}

      <h3>2. Ask your first question</h3>
      <p>Replace the words in angle brackets. Then open a cited page and check the quote yourself: a prompt asks your client to behave this way, it cannot force it.</p>
      <p>
        Step by step: <Link href="/guide/verify-pdf-citations-in-claude" prefetch={false}>verify PDF citations in Claude</Link>. New to the words here: <Link href="/guide/what-is-an-ai-ontology" prefetch={false}>what is an AI ontology</Link>.
      </p>
      <ul className={styles.prompts}>
        {QUICKSTART_PROMPTS.map(({ title, prompt }) => (
          <li key={title}>
            <h4>{title}</h4>
            <p>{prompt}</p>
            <DocsCopyButton value={prompt} label="Copy prompt" />
          </li>
        ))}
      </ul>

      <h3>3. Build a World from your own files</h3>
      <ol className={styles.flow}>
        {QUICKSTART_FLOW.map(({ title, text }) => (
          <li key={title}>
            <strong>{title}</strong>
            <span>{text}</span>
          </li>
        ))}
      </ol>

      <h3>Before and after</h3>
      <p>Two changes we measured on the same questions, in our own runs. They are not a promise about your documents.</p>
      <div className="table-scroll">
        <table className="docs-table">
          <thead><tr><th>Test</th><th>Before</th><th>After</th><th>Limits</th></tr></thead>
          <tbody>
            {QUICKSTART_BEFORE_AFTER.map((row) => (
              <tr key={row.test}>
                <td data-label="Test">{row.test}</td>
                <td data-label="Before">{row.before}</td>
                <td data-label="After">{row.after}</td>
                <td data-label="Limits">{row.limits}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>End-to-end runs, with no earlier figure to compare:</p>
      <ul>
        {QUICKSTART_STANDING.map(({ test, result }) => <li key={test}>{test}: <strong>{result}</strong></li>)}
      </ul>
      <p className="fine">Conditions and other systems&apos; published figures are on <Link href="/benchmarks" prefetch={false}>/benchmarks</Link>.</p>
    </div>
  );
}

export function GuidePage({ language }: { language: GuideLanguage }) {
  const korean = language === "ko";
  const ui = GUIDE_UI[language];
  const chapters = GUIDE[language];
  const ids = chapters.map((chapter) => chapter.id);
  if (!korean) ids.unshift("quick-start");
  const list = (
    <ul className={`${layout.list} ${styles.toc}`}>
      {korean ? null : <li><a className={layout.link} href="#quick-start">5-minute start</a></li>}
      {chapters.map((chapter) => (
        <li key={chapter.id}>
          <a className={layout.link} href={`#${chapter.id}`}>{chapter.title}</a>
        </li>
      ))}
    </ul>
  );
  const trail = korean
    ? [{ name: "한국어 안내", path: "/ko" }, { name: ui.title, path: "/ko/guide" }]
    : [{ name: ui.title, path: "/guide" }];

  return (
    <PublicSitePage template="T3" path={korean ? undefined : "/guide"}>
      <BreadcrumbJsonLd trail={trail} />
      <section className="scene doc docs-reading-surface" aria-labelledby="guide-title">
        <div className="shell"><div className={layout.layout}>
          <div className={`${layout.rail} ${styles.rail}`} data-guide-rail="">
            <GuideTocSpy ids={ids} />
            <nav className={layout.column} aria-label={ui.contents}>{list}</nav>
            <details className={layout.disclosure}>
              <summary>{ui.contents}</summary>
              <nav aria-label={ui.contents}>{list}</nav>
            </details>
          </div>
          <div className="body">
            <div className="stack">
              <h1 className="document-title" id="guide-title">{ui.title}</h1>
            </div>
            <div className={`stack docs-body ${layout.readingLayout}`}>
              <p className="lede">{ui.lede}</p>
              <div className={`stack ${layout.articleContent}`}>
                {korean ? null : <GuideQuickstart remote={remoteMcpEnabled()} />}
                {/* Said once; only the chapters that need a key carry their own line. */}
                <p className={`fine ${styles.apiKey}`}>{ui.apiKey.none}</p>
                {chapters.map((chapter) => (
                  <section key={chapter.id} id={chapter.id} className={`stack ${styles.chapter}`} aria-labelledby={`${chapter.id}-heading`}>
                    <h2 id={`${chapter.id}-heading`}>{chapter.title}</h2>
                    {/* Whether this chapter's steps need an API key (ENABLEMENT-GAP §4.0-1), from guide-content.ts. */}
                    {guideChapterApiKey(chapter.id) === "some" ? (
                      <p className={`fine ${styles.apiKey}`} data-api-key="some">{ui.apiKey.some}</p>
                    ) : null}
                    {chapter.blocks.map((block, index) => <Block key={index} block={block} language={language} />)}
                    <p className={`fine ${styles.where}`}>
                      <span>{ui.where}</span>
                      {chapter.links.map((link) => <ChapterLink key={link.href} link={link} language={language} />)}
                    </p>
                  </section>
                ))}
              </div>
            </div>
            <p className="fine">{ui.reviewed} {reviewDate(language)}</p>
            <p className="fine">
              {ui.feedbackLead}{" "}
              <a href={`mailto:support@tavonel.com?subject=${encodeURIComponent(ui.feedbackSubject)}`}>{ui.feedbackLink}</a>
              {korean ? "" : "."}
            </p>
          </div>
        </div></div>
      </section>
    </PublicSitePage>
  );
}
