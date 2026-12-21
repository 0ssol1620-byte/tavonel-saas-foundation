import Link from "next/link";
import type { Route } from "next";
import V34Page from "@/components/v34/shell/v34-page";
import { Bridge } from "@/components/v34/ui/bridge";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { createWorldAction } from "@/components/v34/ui/create-world";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { surfaceClass } from "@/components/v34/ui/surface";
import { Tag } from "@/components/v34/ui/tag";
import { Walkthrough } from "@/components/v34/walkthrough/walkthrough";
import {
  FILM_COPY, QUIET_PROOF, quietProofDuration, quietProofFile, quietProofHas, quietProofState,
} from "@/lib/v34/film-quiet-proof";
import { MCP_LIVE_EXTENSION_TOOL_COUNT, MCP_TOOLS } from "@/lib/mcp-tools";
import { PIPELINE_CTA, PIPELINE_SECTION, PIPELINE_STEPS } from "@/lib/v34/pipeline";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "@/lib/v34/public-corpus";
import { WALKTHROUGH_QUOTE, WALKTHROUGH_STEPS } from "@/lib/v34/walkthrough";
import {
  ARCHITECTURE, CASES, CONNECT, FINAL, HERO, JOURNAL, PROOF_TRACE, TRUST, WALKTHROUGH, WALKTHROUGH_ANCHOR,
} from "./home-content";
import { FilmSlot } from "./film-slot";
import HomeAnalytics from "./home-analytics";
import HomeDropGuard from "./home-drop-guard";
import { Pipeline } from "./pipeline";
import s from "./home.module.css";

/** "01", "02", ... counted from the list position. */
const ordinal = (index: number) => String(index + 1).padStart(2, "0");

/** The step number of a line of the proof trace, counted from the order the trace reads in (answer, its citation, its source). */
const TRACE_ORDER = ["answer", "cite", "source"] as const;
const traceStep = (line: (typeof TRACE_ORDER)[number]) => ordinal(TRACE_ORDER.indexOf(line));

/**
 * The film (dark-theme stage 1: the hero's main picture is the product film, not a second World
 * canvas; the World is one link away) and the two ways on: the guide and the World itself. The film's
 * files are checked at render time, and the home page is dynamic, so the film is picked up as soon as
 * it is deployed.
 */
function HeroArt() {
  const film = quietProofState() === "player";
  const optional = (name: string) => (film && quietProofHas(name) ? quietProofFile(name) : undefined);
  return (
    <div className={s.artStack}>
      <FilmSlot
        src={film ? quietProofFile(QUIET_PROOF.mp4) : undefined}
        poster={optional(QUIET_PROOF.poster)}
        captions={optional(QUIET_PROOF.captions)}
        durationLabel={quietProofDuration()}
      />
      <p className={s.artLinks}>
        <Link className={s.worldLink} href={FILM_COPY.guide.href as Route} prefetch={false}>{FILM_COPY.guide.label}</Link>
        <Link className={s.worldLink} href={HERO.worldLink.href} prefetch={false}>{HERO.worldLink.label}</Link>
      </p>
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
 * The section starts where the hero ends. Since dark-theme stage 3.1 it is on the deep ground like
 * the rest of the body, so the edge is the window's own hairline ring; no paper surface remains on
 * the home body. The window is pulled up by clamp(48px, 6vw, 96px) (32px on a phone), and
 * the hero gives that much of its bottom padding away (ui/hero.module.css: .hasBridge), so the
 * window never lands on the layer index.
 *
 * Dots P1: the proof trace reads answer-first. The answer spans the full width at the top of the
 * window; the evidence row below it holds the source record (with its link to the original release)
 * and the locator a citation carries (page and bbox1000 region). It prints no corpus count: a tally of
 * a small public corpus reads as a test fixture, so the architecture below names the layers instead.
 *
 * What it shows is real data and nothing else: the walkthrough's own source and answer
 * (lib/v34/walkthrough.ts). It types no figure and states no behaviour the product does not have. Server component, no script: the first screen gains proof without gaining
 * client JavaScript.
 */
function EvidenceBridge() {
  return (
    <section className={`${surfaceClass("deep")} ${s.bridgeBand}`} aria-label={PROOF_TRACE.regionLabel} data-proof-trace="">
      <figure className={s.window} data-hero-window="">
        <span className={s.windowAmbient} aria-hidden="true" />
        <div className={s.windowBar}>
          <span className={s.windowBarTitle}><span className={s.liveDot} aria-hidden="true" />{PROOF_TRACE.title}</span>
          <span className={s.windowBarCount}>{PROOF_TRACE.scope}</span>
        </div>
        <div className={s.answerFirst}>
          <p className={s.windowKicker}><span className={s.stepNo}>{traceStep("answer")}</span>{PROOF_TRACE.answerLabel}</p>
          <p className={s.windowAnswer}>{WINDOW_ANSWER.title}</p>
          <p className={s.windowCite}><span className={s.stepNo}>{traceStep("cite")}</span>{PROOF_TRACE.citeLabel} <span className={s.citeTitle}>{WINDOW_RELATION.title}</span></p>
        </div>
        <div className={s.evidenceRow}>
          <div className={s.windowCell}>
            <p className={s.windowKicker}><span className={s.stepNo}>{traceStep("source")}</span>{PROOF_TRACE.sourceLabel}</p>
            <p className={s.windowSource}>{WINDOW_SOURCE.title}</p>
            <p className={s.windowMeta}>{WINDOW_SOURCE.meta}</p>
            <a className={s.sourceLink} href={WINDOW_SOURCE.url} target="_blank" rel="noopener noreferrer">
              {WINDOW_SOURCE.linkLabel} →
            </a>
          </div>
          <div className={s.locator} data-locator="">
            <div className={s.locatorPage} role="img" aria-label={PROOF_TRACE.locatorFigureLabel}>
              <span className={s.locatorLine} />
              <span className={s.locatorLine} />
              <span className={s.locatorLine} />
              <span className={s.locatorLine} />
              <span className={s.locatorBox} />
            </div>
            <div className={s.locatorText}>
              <p className={s.windowKicker}>{PROOF_TRACE.locatorLabel}</p>
              <p className={s.windowMeta}>{PROOF_TRACE.locatorText}</p>
            </div>
          </div>
        </div>
      </figure>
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
      <HomeDropGuard draggingClass={s.dragging!} />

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
              <li key={l.kind} className={s.layerChip}>{String(l.layer).padStart(2, "0")} / {l.kind}</li>
            ))}
          </ol>
        }
      />

      <EvidenceBridge />

      <Section id={WALKTHROUGH_ANCHOR} surface="deep" accent title={WALKTHROUGH.title} lead={WALKTHROUGH.lead}>
        <Walkthrough />
        <div className={s.proof} data-corpus-index="">
          <div className={s.proofHead}>
            <Tag kind="Public reference corpus" />
            <h3 className={s.proofTitle}>{ARCHITECTURE.title}</h3>
          </div>
          <p className={s.corpusNote}>{ARCHITECTURE.lead}</p>
          <ol className={s.archLayers} aria-label={ARCHITECTURE.layersLabel} data-corpus-layers="">
            {stats.layers.map((layer) => {
              const copy = ARCHITECTURE.layers.find((entry) => entry.kind === layer.kind);
              if (!copy) throw new Error(`home: no architecture copy for the "${layer.kind}" layer`);
              return (
                <li key={layer.kind} className={s.archLayer}>
                  <span className={s.stepNo}>{ordinal(layer.layer - 1)}</span>
                  <h4 className={s.archName}>{copy.name}</h4>
                  <p className={s.archText}>{copy.text}</p>
                </li>
              );
            })}
          </ol>
          <div className={s.verify} data-bbox-verification="">
            <div className={s.verifyHead}>
              <h4 className={s.verifyTitle}>{ARCHITECTURE.verify.title}</h4>
              <p className={s.verifyLead}>{ARCHITECTURE.verify.lead}</p>
            </div>
            <ol className={s.verifySteps} aria-label={ARCHITECTURE.verify.stepsLabel}>
              {ARCHITECTURE.verify.steps.map((step, i) => (
                <li key={step.label} className={s.verifyStep}>
                  <p className={s.windowKicker}><span className={s.stepNo}>{ordinal(i)}</span>{step.label}</p>
                  <p className={s.verifyText}>{step.text}</p>
                </li>
              ))}
            </ol>
          </div>
          <p className={s.corpusNote}>
            {ARCHITECTURE.explainer}{" "}
            <Link className={s.textLink} href={ARCHITECTURE.link.href} prefetch={false}>{ARCHITECTURE.link.label}</Link>
          </p>
          <details className={s.release} data-release-context="">
            <summary className={s.releaseSummary}>{ARCHITECTURE.releaseSummary}</summary>
            <div className={s.releaseBody}>
              <p className={s.releaseMeta}>{WINDOW_SOURCE.title} · {WINDOW_SOURCE.meta}</p>
              <p className={s.releaseMeta}>{WINDOW_RELATION.title} · {WINDOW_RELATION.meta}</p>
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
          </details>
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

      <Section surface="deep" accent title={PIPELINE_SECTION.title} lead={PIPELINE_SECTION.lead}>
        <Pipeline steps={PIPELINE_STEPS} label={PIPELINE_SECTION.tablistLabel} cta={PIPELINE_CTA} />
      </Section>

      <Section surface="deep" accent eyebrow={CASES.eyebrow} title={CASES.title} lead={CASES.lead}>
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
        surface="deep"
        accent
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
            <p className={s.toolCount} data-mcp-tools="">
              <span className={s.toolCountValue}>{MCP_TOOLS.length + MCP_LIVE_EXTENSION_TOOL_COUNT}</span>
              <span className={s.toolCountLabel}>{CONNECT.toolsLabel}</span>
            </p>
          </div>
        }
      >
        <div className={s.connectActions}>
          <ButtonLink href={CONNECT.primary.href} tone="onDark">{CONNECT.primary.label}</ButtonLink>
          <ButtonLink href={CONNECT.secondary.href} tone="secondary">{CONNECT.secondary.label}</ButtonLink>
        </div>
      </Section>

      <Section surface="deep" accent title={TRUST.title} lead={TRUST.lead}>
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

      <Bridge tone="deep" accent eyebrow={JOURNAL.eyebrow} title={JOURNAL.title} href={JOURNAL.href} label={JOURNAL.label} />

      <FinalCta title={FINAL.title} secondary={FINAL.secondary} tone="deep" large accent />
    </>
  );
}

export default function Home() {
  return (
    <V34Page route="home">
      <HomeBody />
    </V34Page>
  );
}
