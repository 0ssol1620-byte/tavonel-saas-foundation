import Link from "next/link";
import type { Route } from "next";
import V34Page from "@/components/v34/shell/v34-page";
import { Bridge } from "@/components/v34/ui/bridge";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { createWorldAction } from "@/components/v34/ui/create-world";
import { SELF_SERVE_CTA } from "@/lib/site-navigation";
import { appleBridge, MEMORY_CHART, PROOF_STRIP, TRIAL_NOTE, type ProofTile } from "@/lib/v34/home-benchmarks";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { ProofSurface } from "@/components/v34/ui/proof-surface";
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

/**
 * The evidence bridge: the window that crosses the edge under the hero. It shows one Apple figure
 * twice -- the FY2025 10-K states it in millions, the 2026 proxy statement rounds it -- with the
 * compiler's own page and region for each and a crop rendered from the committed filing
 * (lib/v34/home-benchmarks.ts). Server component, no script.
 */
function EvidenceBridge() {
  const bridge = appleBridge();
  return (
    <section id={HERO.secondaryAnchor} className={`${surfaceClass("deep")} ${s.bridgeBand}`} aria-label={PROOF_TRACE.regionLabel} data-proof-trace="">
      <figure className={s.window} data-hero-window="">
        <span className={s.windowAmbient} aria-hidden="true" />
        <div className={s.windowBar}>
          <span className={s.windowBarTitle}><span className={s.liveDot} aria-hidden="true" />{PROOF_TRACE.title}</span>
          <span className={s.windowBarCount}>{PROOF_TRACE.scope}</span>
        </div>
        <div className={s.answerFirst}>
          <p className={s.windowKicker}>{bridge.question}</p>
          <p className={s.windowAnswer}>{bridge.answer}</p>
          <p className={s.windowCite}>{bridge.check}</p>
        </div>
        <div className={s.evidenceRow}>
          {bridge.filings.map((filing) => (
            <div key={filing.id} className={s.filing} data-locator="">
              <p className={s.windowKicker}>{filing.name}</p>
              <p className={s.filingFigure}>{filing.figure}</p>
              <p className={s.windowMeta}>{filing.note}</p>
              <div className={s.filingPage}>
                <ProofSurface
                  assetClass="source-evidence"
                  evidence={{ source: filing.file, page: filing.page, bbox1000: filing.bbox1000, coordinateSpace: "bbox1000" }}
                  source={{ world: filing.documentId, digest: filing.sourceSha256.replace("sha256:", ""), origin: "public-source" }}
                  caption={`${filing.name} · ${filing.representation}`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- a committed render of the cited region, sized by its own width and height */}
                  <img
                    className={s.filingImg}
                    src={filing.crop.file}
                    width={filing.crop.width}
                    height={filing.crop.height}
                    alt={`${filing.name}, page ${filing.page}: the cited region stating ${filing.figure}`}
                    loading="lazy"
                    decoding="async"
                  />
                </ProofSurface>
              </div>
              <a className={s.sourceLink} href={filing.href} target="_blank" rel="noopener noreferrer">{PROOF_TRACE.openLabel} →</a>
            </div>
          ))}
        </div>
      </figure>
    </section>
  );
}

/** The counts behind the figures, then one public memory benchmark beside other vendors' own numbers. */
function ProofNumbers() {
  return (
    <Section surface="deep" accent title={PROOF_STRIP.title} lead={PROOF_STRIP.lead}>
      <ul className={s.tiles} data-proof-strip="">
        {(PROOF_STRIP.tiles as readonly ProofTile[]).map((tile) => (
          <li key={tile.id} className={s.tile}>
            <h3 className={s.tileTitle}>{tile.title}</h3>
            <p className={s.tileValue}>{tile.value}</p>
            <p className={s.tileCount}>{tile.passed} of {tile.questions} {tile.counted ?? "correct"}</p>
            <p className={s.tileText}>{tile.detail}</p>
            {tile.link ? <a className={s.textLink} href={tile.link.href}>{tile.link.label}</a> : null}
          </li>
        ))}
      </ul>
      <figure className={s.chart} data-memory-chart="">
        <figcaption className={s.chartCaption}>
          <h3 className={s.chartTitle}>{MEMORY_CHART.title}</h3>
          <p className={s.corpusNote}>{MEMORY_CHART.caption}</p>
        </figcaption>
        <ol className={s.bars}>
          {MEMORY_CHART.rows.map((row) => (
            <li key={row.id} className={`${s.barRow} ${"ours" in row ? s.barOurs : ""}`} data-bar={row.id}>
              <span className={s.barName}>
                {"source" in row ? <a className={s.barSource} href={row.source} target="_blank" rel="noopener noreferrer">{row.name}</a> : row.name}
              </span>
              <span className={s.barTrack} aria-hidden="true"><span className={s.barFill} style={{ width: `${row.value}%` }} /></span>
              <span className={s.barValue}>{row.value.toFixed(1)}%</span>
              <span className={s.barNote}>
                {"otherMetric" in row ? <strong className={s.barFlag}>{row.otherMetric}. </strong> : null}
                {row.condition}
              </span>
            </li>
          ))}
        </ol>
        <p className={s.axis} aria-hidden="true">{MEMORY_CHART.axis.map((mark) => <span key={mark} className={s.axisMark}>{mark}</span>)}</p>
      </figure>
    </Section>
  );
}

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function HomeBody() {
  const stats = PUBLIC_CORPUS_STATS(readPublicCorpus());
  const action = createWorldAction();
  const selfServe = action.href === SELF_SERVE_CTA.href;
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
            <ButtonLink href={action.href} tone="onDark" analytics="hero-primary">{selfServe ? SELF_SERVE_CTA.label : action.label}</ButtonLink>
            <a className={s.watch} href={`#${HERO.secondaryAnchor}`} data-analytics="hero-secondary">{HERO.secondary}</a>
            {selfServe ? <p className={s.note}>{TRIAL_NOTE}</p> : null}
          </>
        }
        art={<HeroArt />}
      />

      <EvidenceBridge />
      <ProofNumbers />

      <Section id={WALKTHROUGH_ANCHOR} surface="deep" accent title={WALKTHROUGH.title} lead={WALKTHROUGH.lead}>
        <Walkthrough />
        <div className={s.proof} data-corpus-index="">
          <p className={s.footLinks}>
            <Link className={s.textLink} href={ARCHITECTURE.link.href} prefetch={false}>{ARCHITECTURE.link.label}</Link>
          </p>
          <details className={s.release} data-corpus-details="">
            <summary className={s.releaseSummary}>{ARCHITECTURE.summary}</summary>
            <div className={s.releaseBody}>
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
          <p className={s.corpusNote}>{ARCHITECTURE.explainer}</p>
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
        <p className={s.corpusNote} data-connect-eligibility="">{CONNECT.eligibility}</p>
      </Section>

      <Section surface="deep" accent title={TRUST.title} lead={TRUST.lead}>
        <ul className={s.trust}>
          {TRUST.items.map((t) => (
            <li key={t.href} className={s.trustItem}>
              <p className={s.trustKicker}>{t.kicker}</p>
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
