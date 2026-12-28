import Link from "next/link";
import type { Route } from "next";
import type { ReactNode } from "react";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { ArticleToc } from "@/components/v34/ui/article-toc";
import { Section } from "@/components/v34/ui/section";
import { surfaceClass } from "@/components/v34/ui/surface";
import type { AnswerCell, AnswerPageContent, AnswerTable } from "@/lib/answer-pages";
import type { ArticleHeading, GuideArticle } from "@/lib/guide-article";
import { primaryCallToAction } from "@/lib/commercial-state";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { jsonLdHtml } from "@/lib/structured-data";
import s from "./answer-page.module.css";
import { FIT, FitCards, FlowDiagram, isNotShownTable, NOT_SHOWN, NotShown, ScoreChart, showsFlow } from "./answer-page-visuals";

const longDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** FAQPage for questions and answers the same page prints in the open. */
function faqPage(items: readonly { readonly question: string; readonly answer: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: { "@type": "Answer", text: item.answer },
    })),
  };
}

const cellText = (cell: AnswerCell | undefined) => (cell === undefined ? "" : typeof cell === "string" ? cell : cell.text);

function Cell({ cell, system }: { cell: AnswerCell; system: AnswerCell }) {
  if (typeof cell === "string") return <>{cell}</>;
  return (
    <a className={s.link} href={cell.href} rel="noopener noreferrer" aria-label={`${cell.text}: ${typeof system === "string" ? system : system.text}`}>
      {cell.text}
    </a>
  );
}

function Table({ table, headingId }: { table: AnswerTable; headingId?: string }) {
  return (
    <Section surface="deep" title={table.title} lead={table.lead} headingId={headingId}>
      <ScoreChart table={table} />
      <ScrollTable
        label={table.title}
        columns={table.columns}
        rows={table.rows.map((row) => row.map((cell, index) => <Cell key={index} cell={cell} system={row[0]!} />))}
      />
      {table.notes.map((note) => <p key={note} className={s.note}>{note}</p>)}
    </Section>
  );
}

/**
 * The body of an answer page, inside the V34 frame its page file draws: the question as the h1, the direct answer under it, then a table, any steps, the
 * follow-up questions in plain sight and the two ways in. The words are `lib/answer-pages.ts`.
 */
export default function AnswerPage({ content, figure, article }: { content: AnswerPageContent; figure?: ReactNode; article?: GuideArticle }) {
  // "Start free" where self-serve is on, the access action where it is not.
  const start = primaryCallToAction();
  // A page's own "What we have not shown" table is drawn as the callout, in place of a table.
  const ownLimits = content.moreTables?.find(isNotShownTable);
  const limits = ownLimits
    ? ownLimits.rows.map(([title, detail]) => ({ title: cellText(title), detail: cellText(detail) }))
    : (content.notShown?.items ?? NOT_SHOWN[content.path])?.map((title) => ({ title, detail: undefined }));
  const anchors = article?.anchors;
  const extraTables = content.moreTables?.filter((table) => !isNotShownTable(table)) ?? [];
  const limitsTitle = content.notShown?.title ?? "What we have not shown";
  // The h2s this page draws, in the order it draws them.
  const contents: ArticleHeading[] = anchors
    ? [
        ...(figure ? [anchors.figure] : []),
        ...(FIT[content.path] ? [{ id: "which-one-fits", text: "Which one fits" }] : []),
        { id: anchors.table, text: content.table.title },
        ...(showsFlow(content.path) ? [{ id: anchors.flow, text: "How a Tavonel citation is made" }] : []),
        ...(content.steps ? [{ id: anchors.steps, text: content.steps.title }] : []),
        ...extraTables.map((table, index) => ({ id: anchors.moreTables[index]!, text: table.title })),
        ...(limits ? [{ id: anchors.limits, text: limitsTitle }] : []),
        { id: anchors.qa, text: "Questions and answers" },
        ...(content.sources ? [{ id: anchors.sources, text: "Sources" }] : []),
      ]
    : [];
  return (
    <>
      <BreadcrumbJsonLd trail={content.trail} />
      {content.faqSchema ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(faqPage(content.qa)) }} /> : null}
      {article ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(article.jsonLd) }} /> : null}
      <Hero
        variant="sub"
        surface="deep"
        eyebrow={content.eyebrow}
        title={content.title}
        lead={content.answer}
        actions={
          <>
            <ButtonLink href={EXPLORE_CTA.href} tone="onDark">{EXPLORE_CTA.label}</ButtonLink>
            <ButtonLink href={start.href} tone="secondary">{start.label}</ButtonLink>
          </>
        }
      />

      {article ? (
        <div className={`${surfaceClass("deep")} ${s.intro}`}>
          <div className={s.introShell}>
            <p className={s.byline}>
              <span>{article.author}</span>
              <span>Published <time dateTime={article.published}>{longDate(article.published)}</time></span>
              <span>Updated <time dateTime={article.modified}>{longDate(article.modified)}</time></span>
            </p>
            <ArticleToc items={contents} className={s.toc} />
          </div>
        </div>
      ) : null}

      {figure}

      {FIT[content.path] ? (
        <Section surface="deep" title="Which one fits" headingId={article ? "which-one-fits" : undefined}>
          <FitCards path={content.path} />
        </Section>
      ) : null}

      <Table table={content.table} headingId={anchors?.table} />

      {showsFlow(content.path) ? (
        <Section surface="deep" title="How a Tavonel citation is made" headingId={anchors?.flow}>
          <FlowDiagram />
        </Section>
      ) : null}

      {content.steps ? (
        <Section surface="deep" title={content.steps.title} headingId={anchors?.steps}>
          <ol className={s.steps}>
            {content.steps.items.map((step) => (
              <li key={step.title} className={s.step}>
                <h3 className={s.itemTitle}>{step.title}</h3>
                <p className={s.text}>{step.text}</p>
                {step.code ? (
                  <figure className={s.code}>
                    <figcaption className={s.codeLabel}>{step.code.label}</figcaption>
                    <pre className={s.pre} tabIndex={0} role="group" aria-label={step.code.label}><code>{step.code.body}</code></pre>
                  </figure>
                ) : null}
              </li>
            ))}
          </ol>
        </Section>
      ) : null}

      {extraTables.map((table, index) => <Table key={table.title} table={table} headingId={anchors?.moreTables[index]} />)}

      {limits ? (
        <Section surface="deep" title={limitsTitle} lead={ownLimits?.lead} headingId={anchors?.limits}>
          <NotShown items={limits} />
          {ownLimits?.notes.map((note) => <p key={note} className={s.note}>{note}</p>)}
        </Section>
      ) : null}

      <Section surface="deep" title="Questions and answers" headingId={anchors?.qa}>
        <div className={s.qa}>
          {content.qa.map((item) => (
            <div key={item.question} className={s.qaItem}>
              <h3 className={s.itemTitle}>{item.question}</h3>
              <p className={s.text}>{item.answer}</p>
            </div>
          ))}
        </div>
        <ul className={s.related} aria-label="Related pages">
          {content.related.map((link) => (
            <li key={link.href}>
              <Link className={s.link} href={link.href as Route} prefetch={false}>{link.label}</Link>
            </li>
          ))}
        </ul>
      </Section>

      {content.sources ? (
        <Section surface="deep" title="Sources" headingId={anchors?.sources}>
          <ul className={s.related}>
            {content.sources.map((source) => (
              <li key={source.href}>
                <a className={s.link} href={source.href} rel="noopener noreferrer">{source.label}</a>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <FinalCta title="Open a source before you trust an answer." cta={EXPLORE_CTA} secondary={start} tone="deep" />
    </>
  );
}
