import Link from "next/link";
import type { Route } from "next";
import type { ReactNode } from "react";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { Section } from "@/components/v34/ui/section";
import type { AnswerCell, AnswerPageContent, AnswerTable } from "@/lib/answer-pages";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { jsonLdHtml } from "@/lib/structured-data";
import s from "./answer-page.module.css";
import { FIT, FitCards, FlowDiagram, isNotShownTable, NOT_SHOWN, NotShown, ScoreChart, showsFlow } from "./answer-page-visuals";

const SIGN_IN = { href: "/login", label: "Sign in" } as const;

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

function Table({ table }: { table: AnswerTable }) {
  return (
    <Section surface="deep" title={table.title} lead={table.lead}>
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
export default function AnswerPage({ content, figure }: { content: AnswerPageContent; figure?: ReactNode }) {
  // A page's own "What we have not shown" table is drawn as the callout, in place of a table.
  const ownLimits = content.moreTables?.find(isNotShownTable);
  const limits = ownLimits
    ? ownLimits.rows.map(([title, detail]) => ({ title: cellText(title), detail: cellText(detail) }))
    : (content.notShown?.items ?? NOT_SHOWN[content.path])?.map((title) => ({ title, detail: undefined }));
  return (
    <>
      <BreadcrumbJsonLd trail={content.trail} />
      {content.faqSchema ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(faqPage(content.qa)) }} /> : null}
      <Hero
        variant="sub"
        surface="deep"
        eyebrow={content.eyebrow}
        title={content.title}
        lead={content.answer}
        actions={
          <>
            <ButtonLink href={EXPLORE_CTA.href} tone="onDark">{EXPLORE_CTA.label}</ButtonLink>
            <ButtonLink href={SIGN_IN.href} tone="secondary">{SIGN_IN.label}</ButtonLink>
          </>
        }
      />

      {figure}

      {FIT[content.path] ? (
        <Section surface="deep" title="Which one fits">
          <FitCards path={content.path} />
        </Section>
      ) : null}

      <Table table={content.table} />

      {showsFlow(content.path) ? (
        <Section surface="deep" title="How a Tavonel citation is made">
          <FlowDiagram />
        </Section>
      ) : null}

      {content.steps ? (
        <Section surface="deep" title={content.steps.title}>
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

      {content.moreTables?.filter((table) => !isNotShownTable(table)).map((table) => <Table key={table.title} table={table} />)}

      {limits ? (
        <Section surface="deep" title={content.notShown?.title ?? "What we have not shown"} lead={ownLimits?.lead}>
          <NotShown items={limits} />
          {ownLimits?.notes.map((note) => <p key={note} className={s.note}>{note}</p>)}
        </Section>
      ) : null}

      <Section surface="deep" title="Questions and answers">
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
        <Section surface="deep" title="Sources">
          <ul className={s.related}>
            {content.sources.map((source) => (
              <li key={source.href}>
                <a className={s.link} href={source.href} rel="noopener noreferrer">{source.label}</a>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <FinalCta title="Open a source before you trust an answer." cta={EXPLORE_CTA} secondary={SIGN_IN} tone="deep" />
    </>
  );
}
