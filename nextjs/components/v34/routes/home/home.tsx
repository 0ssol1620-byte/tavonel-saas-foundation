import Link from "next/link";
import type { Route } from "next";
import V34Page from "@/components/v34/shell/v34-page";
import { Bridge } from "@/components/v34/ui/bridge";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { createWorldAction } from "@/components/v34/ui/create-world";
import { SELF_SERVE_CTA } from "@/lib/site-navigation";
import { appleBridge, MEMORY_CHART, ONTOLOGY_GUIDE_HREF, PROOF_STRIP, TRIAL_NOTE, type ProofTile } from "@/lib/v34/home-benchmarks";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { surfaceClass } from "@/components/v34/ui/surface";
import { Tag } from "@/components/v34/ui/tag";
import { HardCases } from "@/components/v34/hard-cases/hard-cases";
import { PatentSheet, ProofStage } from "@/components/v34/proof-stage/proof-stage";
import { Walkthrough } from "@/components/v34/walkthrough/walkthrough";
import {
  FILM_COPY, QUIET_PROOF, quietProofDuration, quietProofFile, quietProofFilm, quietProofHas, quietProofState,
} from "@/lib/v34/film-quiet-proof";
import { MCP_LIVE_EXTENSION_TOOL_COUNT, MCP_TOOLS } from "@/lib/mcp-tools";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "@/lib/v34/public-corpus";
import { WALKTHROUGH_STEPS } from "@/lib/v34/walkthrough";
import {
  ARCHITECTURE, CASES, CONNECT, FINAL, HARD_CASES, HERO, JOURNAL, ONTOLOGY, PROOF_TRACE, TRUST, WALKTHROUGH, WALKTHROUGH_ANCHOR,
} from "./home-content";
import { FilmSlot } from "./film-slot";
import HomeAnalytics from "./home-analytics";
import HomeDropGuard from "./home-drop-guard";
import { MemoryChart } from "./memory-chart";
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
        film={film ? quietProofFilm(QUIET_PROOF.film) : undefined}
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
 * The evidence bridge: the window that crosses the edge under the hero, holding one worked
 * example (components/v34/proof-stage). Server component, no script.
 */
function EvidenceBridge() {
  return (
    <section id={HERO.secondaryAnchor} className={`${surfaceClass("deep")} ${s.bridgeBand}`} aria-label={PROOF_TRACE.regionLabel} data-proof-trace="">
      <div className={s.window} data-hero-window="">
        <div className={s.windowBar}>
          <span className={s.windowBarTitle}>{PROOF_TRACE.title}</span>
          <span className={s.windowBarCount}>{PROOF_TRACE.scope}</span>
        </div>
        <ProofStage />
      </div>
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
      <MemoryChart chart={MEMORY_CHART} />
    </Section>
  );
}

/** Source document, typed node, typed relation, cited page: the four steps of one claim, as an ordered list. */
function OntologyDiagram() {
  const source = appleBridge().filings[0]!;
  const titles = [source.name, ONTOLOGY.entity, ONTOLOGY.relation, `Page ${source.page}`];
  return (
    <Section id={ONTOLOGY.id} surface="deep" accent eyebrow={ONTOLOGY.eyebrow} title={ONTOLOGY.title} lead={ONTOLOGY.lead}>
      <ol className={s.onto} data-ontology="">
        {ONTOLOGY.steps.map((step, i) => (
          <li key={step.label} className={s.ontoNode}>
            <p className={s.ontoLabel}><span className={s.stepNo}>{ordinal(i)}</span>{step.label}</p>
            <h3 className={s.ontoTitle}>{titles[i]}</h3>
            <p className={s.ontoText}>{step.text}</p>
            {"chips" in step ? (
              <ul className={s.ontoChips}>
                {step.chips.map((chip) => <li key={chip} className={s.ontoChip}>{chip}</li>)}
              </ul>
            ) : null}
          </li>
        ))}
      </ol>
      <p className={s.corpusNote}>{ONTOLOGY.note}</p>
      <p className={s.footLinks}>
        <Link className={s.textLink} href={ONTOLOGY_GUIDE_HREF as Route} prefetch={false}>{ONTOLOGY.linkLabel}</Link>
      </p>
    </Section>
  );
}

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function HomeBody() {
  const stats = PUBLIC_CORPUS_STATS(readPublicCorpus());
  const start = createWorldAction();
  const selfServe = start.href === SELF_SERVE_CTA.href;
  /* The same free-start destination as /pricing, so /login heads the page with the evaluation. */
  const action = selfServe ? { ...start, href: `${SELF_SERVE_CTA.href}?start=free` as const } : start;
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

      <Section id={HARD_CASES.id} surface="deep" accent title={HARD_CASES.title} lead={HARD_CASES.lead}>
        <HardCases patentSheet={<PatentSheet />} />
      </Section>

      <ProofNumbers />

      <Section id={WALKTHROUGH_ANCHOR} surface="deep" accent title={WALKTHROUGH.title} lead={WALKTHROUGH.lead}>
        <Walkthrough />
        <div className={s.howActions} data-how-actions="">
          <ButtonLink href={WALKTHROUGH.actions.primary.href} tone="onDark" analytics={WALKTHROUGH.actions.primary.analytics}>{WALKTHROUGH.actions.primary.label}</ButtonLink>
          <ButtonLink href={WALKTHROUGH.actions.secondary.href} tone="secondary" analytics={WALKTHROUGH.actions.secondary.analytics}>{WALKTHROUGH.actions.secondary.label}</ButtonLink>
          <Link className={s.textLink} href={WALKTHROUGH.actions.tertiary.href} prefetch={false} data-analytics={WALKTHROUGH.actions.tertiary.analytics}>{WALKTHROUGH.actions.tertiary.label}</Link>
        </div>
        <div className={s.proof} data-corpus-index="">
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
          <p className={s.footLinks}>
            <Link className={s.textLink} href={ARCHITECTURE.link.href} prefetch={false}>{ARCHITECTURE.link.label}</Link>
          </p>
          <details className={s.release} data-release-context="">
            <summary className={s.releaseSummary}>{ARCHITECTURE.releaseSummary}</summary>
            <div className={s.releaseBody}>
              <p className={s.releaseMeta}>{WINDOW_SOURCE.title} · {WINDOW_SOURCE.meta}</p>
              <p className={s.releaseMeta}>{WINDOW_RELATION.title} · {WINDOW_RELATION.meta}</p>
            </div>
          </details>
            </div>
          </details>
        </div>
      </Section>

      <OntologyDiagram />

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

      <FinalCta title={FINAL.title} cta={action} secondary={FINAL.secondary} tone="deep" large accent />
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
