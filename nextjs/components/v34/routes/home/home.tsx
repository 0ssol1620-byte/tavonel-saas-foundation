import Link from "next/link";
import V34Page from "@/components/v34/shell/v34-page";
import { Bridge } from "@/components/v34/ui/bridge";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { CorpusStats } from "@/components/v34/ui/corpus-stats";
import { createWorldAction } from "@/components/v34/ui/create-world";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { surfaceClass } from "@/components/v34/ui/surface";
import { Tag } from "@/components/v34/ui/tag";
import { Walkthrough } from "@/components/v34/walkthrough/walkthrough";
import { WorldInstrument } from "@/components/v34/world/world-instrument";
import { PIPELINE_CTA, PIPELINE_SECTION, PIPELINE_STEPS } from "@/lib/v34/pipeline";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "@/lib/v34/public-corpus";
import { WALKTHROUGH_STEPS } from "@/lib/v34/walkthrough";
import { WALKTHROUGH_QUOTE } from "@/lib/v34/walkthrough-quote";
import {
  CASES, CONNECT, FINAL, HERO, JOURNAL, TRUST, WALKTHROUGH, WALKTHROUGH_ANCHOR,
} from "./home-content";
import { FilmSlot } from "./film-slot";
import HomeAnalytics from "./home-analytics";
import HomeDropGuard from "./home-drop-guard";
import { Pipeline } from "./pipeline";
import s from "./home.module.css";

/** "01", "02", ... counted from the list position. */
const ordinal = (index: number) => String(index + 1).padStart(2, "0");

/** The World instrument (it carries its own layer legend with a count per kind) and the way into the full page. */
function HeroArt() {
  return (
    <div className={s.worldStack}>
      <WorldInstrument variant="hero" />
      <Link className={s.worldLink} href={HERO.worldLink.href} prefetch={false}>{HERO.worldLink.label}</Link>
    </div>
  );
}

/** One record of the walkthrough, by the step whose panel it belongs to. */
const recordOf = (label: string) => WALKTHROUGH_STEPS.find((step) => step.label === label)!.record;

const WINDOW_SOURCE = recordOf("Connect");
const WINDOW_RELATION = recordOf("Keep current");
const WINDOW_ANSWER = recordOf("Use with AI");

/**
 * The evidence bridge (taste phase 2-A; extract-taste synthesis 2026-12-12 Top 2, GPT-6.2 review
 * 2026-12-12 §6.1): the Paper↔Instrument edge is not drawn as a rule — the product window crosses it.
 *
 * The section starts where the hero ends and carries the site's own green surface, so it and the
 * film band under it are one light side; the window is pulled up by clamp(48px, 6vw, 96px) (32px on
 * a phone), and the hero gives that much of its bottom padding away (ui/hero.module.css:
 * .hasBridge), so the window never lands on the layer index.
 *
 * What it shows is real data and nothing else: the walkthrough's own source and answer
 * (lib/v34/walkthrough.ts) with the layer counts PUBLIC_CORPUS_STATS computed from the
 * hash-verified corpus between them. It types no figure and states no behaviour the product does
 * not have. Server component, no script: the first screen gains proof without gaining client
 * JavaScript.
 */
function EvidenceBridge({ layers, records, relations }: {
  layers: readonly { readonly kind: string; readonly count: number }[];
  records: number;
  relations: number;
}) {
  return (
    <section className={`${surfaceClass("green")} ${s.bridgeBand}`} aria-label="Compile window">
      <figure className={s.window} data-hero-window="">
        <span className={s.windowAmbient} aria-hidden="true" />
        <div className={s.windowBar}>
          <span className={s.windowBarTitle}>Compile</span>
          <span className={s.windowBarCount}>
            {records.toLocaleString("en-US")} records, {relations.toLocaleString("en-US")} relationships
          </span>
        </div>
        <div className={s.windowBody}>
          <div className={s.windowCell}>
            <p className={s.windowKicker}>Source</p>
            <p className={s.windowSource}>{WINDOW_SOURCE.title}</p>
            <p className={s.windowMeta}>{WINDOW_SOURCE.meta}</p>
          </div>
          <dl className={s.windowRecords}>
            {layers.map((layer) => (
              <div key={layer.kind} className={s.windowRow}>
                <dt className={s.windowRowLabel}>{layer.kind}</dt>
                <dd className={s.windowRowValue}>{layer.count.toLocaleString("en-US")}</dd>
              </div>
            ))}
          </dl>
          <div className={s.windowCell}>
            <p className={s.windowKicker}>Answer</p>
            <p className={s.windowAnswer}>{WINDOW_ANSWER.title}</p>
            <p className={s.windowCite}>Cited to {WINDOW_RELATION.title}</p>
          </div>
        </div>
      </figure>
      {/* The one element on the light side of the crossing: the record the window was read from. */}
      <p className={s.receipt}>
        <span className={s.receiptLabel}>Source record</span>
        <span className={s.receiptTitle}>{WINDOW_SOURCE.title}</span>
        <a className={s.receiptLink} href={WINDOW_SOURCE.url} target="_blank" rel="noopener noreferrer">{WINDOW_SOURCE.linkLabel} →</a>
      </p>
    </section>
  );
}

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function HomeBody() {
  const stats = PUBLIC_CORPUS_STATS(readPublicCorpus());
  const action = createWorldAction();
  return (
    <>
      <HomeAnalytics />
      <HomeDropGuard />

      <Hero
        variant="home"
        bridge
        eyebrow={HERO.eyebrow}
        title={<>{HERO.titleLead}<span className={s.accent}>{HERO.titleAccent}</span></>}
        lead={HERO.lead}
        actions={
          <>
            <ButtonLink href={action.href} tone="onDark" analytics="hero-primary">{action.label}</ButtonLink>
            <a className={s.watch} href={`#${WALKTHROUGH_ANCHOR}`} data-analytics="hero-secondary">{HERO.secondary}</a>
            <p className={s.note}>{HERO.note}</p>
          </>
        }
        art={<HeroArt />}
        foot={
          <ol className={s.layers} aria-label="Record layers, source to change">
            {stats.layers.map((l) => (
              <li key={l.kind}>{String(l.layer).padStart(2, "0")} / {l.kind}</li>
            ))}
          </ol>
        }
      />

      <EvidenceBridge layers={stats.layers} records={stats.records} relations={stats.relations} />

      <FilmSlot />

      <Section id={WALKTHROUGH_ANCHOR} surface="paper" eyebrow={WALKTHROUGH.eyebrow} title={WALKTHROUGH.title} lead={WALKTHROUGH.lead}>
        <Walkthrough />
        <div className={s.proof}>
          <div className={s.proofStats}>
            <Tag kind="Public reference corpus" />
            <CorpusStats
              variant="evidence"
              stats={[
                { label: "Records", value: stats.records },
                { label: "Relationships", value: stats.relations },
                { label: "Public sources", value: stats.sources.total },
              ]}
            />
          </div>
          {/* One quotation, on a hairline, with its source named under it: the evidence block reads window, figures, then the source's own words. */}
          <figure className={s.quote}>
            <blockquote className={s.quoteText}>{WALKTHROUGH_QUOTE.text}</blockquote>
            <figcaption className={s.quoteMeta}>
              <a className={s.quoteLink} href={WALKTHROUGH_QUOTE.url} target="_blank" rel="noopener noreferrer">
                {WALKTHROUGH_QUOTE.source}
              </a>{" "}
              <span className={s.quoteDate}>{WALKTHROUGH_QUOTE.date}</span>
            </figcaption>
          </figure>
        </div>
        <div className={s.demoFoot}>
          <p className={s.footNote}>{WALKTHROUGH.foot}</p>
          <p className={s.footLinks}>
            {WALKTHROUGH.links.map((link) => (
              <Link key={link.href} className={s.textLink} href={link.href} prefetch={false}>{link.label}</Link>
            ))}
          </p>
        </div>
      </Section>

      <Section surface="light" eyebrow={PIPELINE_SECTION.eyebrow} title={PIPELINE_SECTION.title} lead={PIPELINE_SECTION.lead}>
        <Pipeline steps={PIPELINE_STEPS} label={PIPELINE_SECTION.tablistLabel} cta={PIPELINE_CTA} />
      </Section>

      <Section surface="cases" eyebrow={CASES.eyebrow} title={CASES.title} lead={CASES.lead}>
        <ol className={s.cases}>
          {CASES.items.map((c, i) => (
            <li key={c.href} className={s.caseItem}>
              <Link className={s.caseLink} href={c.href} prefetch={false}>
                <span className={s.caseNo}>{ordinal(i)}</span>
                <div className={s.caseBody}>
                  <span className={s.caseLabel}>{c.label}</span>
                  <h3 className={s.caseTitle}>{c.title}</h3>
                  <span className={s.caseText}>{c.text}</span>
                </div>
                <span className={s.caseTag}>{c.tag}</span>
                <span className={s.caseArrow} aria-hidden="true">→</span>
              </Link>
            </li>
          ))}
        </ol>
        <p className={s.casesAll}>
          <Link className={s.textLink} href={CASES.all.href} prefetch={false}>{CASES.all.label}</Link>
        </p>
      </Section>

      <Section
        surface="connect"
        eyebrow={CONNECT.eyebrow}
        title={CONNECT.title}
        lead={CONNECT.lead}
        aside={
          <div className={s.diagram}>
            <div className={s.origin}>
              <p className={s.originName}>{CONNECT.origin.name}</p>
              <p className={s.originDetail}>{CONNECT.origin.detail}</p>
            </div>
            <ul className={s.hosts}>
              {CONNECT.hosts.map((h) => (
                <li key={h.name} className={s.host}>
                  <p className={s.hostName}>{h.name}</p>
                  <p className={s.hostDetail}>{h.detail}</p>
                </li>
              ))}
            </ul>
          </div>
        }
      >
        <div className={s.connectActions}>
          <ButtonLink href={CONNECT.primary.href} tone="onDark">{CONNECT.primary.label}</ButtonLink>
          <ButtonLink href={CONNECT.secondary.href} tone="secondary">{CONNECT.secondary.label}</ButtonLink>
        </div>
      </Section>

      <Section surface="paper" eyebrow={TRUST.eyebrow} title={TRUST.title} lead={TRUST.lead}>
        <ul className={s.trust}>
          {TRUST.items.map((t, i) => (
            <li key={t.href} className={s.trustItem}>
              <p className={s.trustKicker}>{ordinal(i)} / {t.kicker}</p>
              <h3 className={s.trustTitle}>{t.title}</h3>
              <p className={s.trustText}>{t.text}</p>
              <Link className={s.textLink} href={t.href} prefetch={false}>{t.label}</Link>
            </li>
          ))}
        </ul>
      </Section>

      <Bridge eyebrow={JOURNAL.eyebrow} title={JOURNAL.title} href={JOURNAL.href} label={JOURNAL.label} />

      <FinalCta title={FINAL.title} eyebrow={FINAL.eyebrow} secondary={FINAL.secondary} tone="final" />
    </>
  );
}

export default function Home() {
  return (
    <V34Page route="home" surface="paper">
      <HomeBody />
    </V34Page>
  );
}
