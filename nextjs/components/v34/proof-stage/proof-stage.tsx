/* eslint-disable @next/next/no-img-element -- committed renders of public source pages, sized by their own width and height */
import Link from "next/link";
import type { Route } from "next";
import type { ReactNode } from "react";
import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { SYNTHETIC_LABEL } from "@/lib/v34/route-provenance";
import { ProofTraceVisual } from "@/components/v34/routes/home/proof-trace-visual";
import {
  APPLE, DOT_TIERS, FINANCE, MEMORY, PATENT, REDLINE, SOFT_CTA, SYSTEMS, TABS,
  type Box, type InspectRow, type SourceImage, type TabId,
} from "./content";
import s from "./proof-stage.module.css";

/*
  Five worked examples, each leading back to what it rests on. Every control is a native radio, checkbox or
  popover, so the block ships no script, shifts nothing on hydration and works without JavaScript.
  Raw file, region and hash rows live behind "Inspect source".
*/

const TAB_CLASS = [s.t1, s.t2, s.t3, s.t4, s.t5];
const LABEL_CLASS = [s.l1, s.l2, s.l3, s.l4, s.l5];
const PANEL_CLASS = [s.p1, s.p2, s.p3, s.p4, s.p5];

const percent = (part: number, whole: number) => `${(part / whole) * 100}%`;

function Marks({ image, boxes }: { image: SourceImage; boxes: readonly Box[] }) {
  return boxes.map(([x0, y0, x1, y1]) => (
    <span
      key={`${x0}-${y0}`}
      className={s.mark}
      aria-hidden="true"
      data-proof-mark=""
      style={{ left: percent(x0, image.width), top: percent(y0, image.height), width: percent(x1 - x0, image.width), height: percent(y1 - y0, image.height) }}
    />
  ));
}

function Picture({ image, alt }: { image: SourceImage; alt: string }) {
  return <img className={s.img} src={image.file} width={image.width} height={image.height} alt={alt} loading="lazy" decoding="async" />;
}

type Surface = { world: string; digest: string; source: string; page: number; bbox1000: readonly [number, number, number, number]; caption: string };

/** The provenance contract of a source picture; its raw rows are printed by "Inspect source". */
function Sourced({ surface, children }: { surface: Surface; children: ReactNode }) {
  return (
    <ProofSurface
      assetClass="source-evidence"
      provenance="external"
      evidence={{ source: surface.source, page: surface.page, bbox1000: surface.bbox1000, coordinateSpace: "bbox1000" }}
      source={{ world: surface.world, digest: surface.digest, origin: "public-source" }}
      caption={surface.caption}
    >
      {children}
    </ProofSurface>
  );
}

function Rows({ rows }: { rows: readonly InspectRow[] }) {
  return (
    <dl className={s.rows}>
      {rows.map((row) => (
        <div key={row.term} className={s.row}>
          <dt>{row.term}</dt>
          <dd className={s.detail}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Where a figure comes from, in a native popover; raw rows stay folded. `children` is an optional larger view. */
function Inspect({ tab, rows, children }: { tab: TabId; rows: readonly InspectRow[]; children?: ReactNode }) {
  const id = `proof-inspect-${tab}`;
  const titleId = `${id}-title`;
  return (
    <>
      <button type="button" className={s.inspect} popoverTarget={id}>Inspect source</button>
      <div id={id} popover="auto" className={s.modal} role="dialog" aria-labelledby={titleId}>
        <div className={s.modalBar}>
          <p className={s.modalTitle} id={titleId}>Source details</p>
          <button type="button" className={s.inspect} popoverTarget={id} popoverTargetAction="hide">Close</button>
        </div>
        <Rows rows={rows.filter((row) => !row.technical)} />
        {rows.some((row) => row.technical) ? (
          <details className={s.technical} data-technical="">
            <summary className={s.technicalSummary}>Technical details</summary>
            <Rows rows={rows.filter((row) => row.technical)} />
          </details>
        ) : null}
        {children}
      </div>
    </>
  );
}

function Apple() {
  return (
    <div className={s.stack}>
      <p className={s.title}>{APPLE.title}</p>
      <p className={s.note}>{APPLE.check}</p>
      <div className={s.turn}>
        <ProofTraceVisual filings={APPLE.filings} link={APPLE.link} />
      </div>
      <Inspect tab="apple" rows={APPLE.inspect} />
    </div>
  );
}

function Patent() {
  return (
    <div className={s.split}>
      <div className={s.evidence} data-locator="">
        <input type="checkbox" id="proof-upright" className={`${s.hiddenInput} ${s.upright}`} />
        <label htmlFor="proof-upright" className={s.chip}>Turn the sheet upright</label>
        <div className={`${s.turn} ${s.sheetTurn}`}>
          <Sourced surface={PATENT.surface}>
            <div className={s.sheet}>
              <span className={s.plate}>
                <Picture image={PATENT.image} alt={PATENT.alt} />
                <Marks image={PATENT.image} boxes={PATENT.marks} />
              </span>
            </div>
          </Sourced>
        </div>
      </div>
      <div className={s.copy}>
        <p className={s.badge} data-routing="">{PATENT.badge}</p>
        <p className={s.title}>{PATENT.title}</p>
        <ul className={s.numerals} aria-label="Reference numerals">
          {PATENT.numerals.map((numeral) => <li key={numeral} className={s.numeral}>{numeral}</li>)}
        </ul>
        <p className={s.answer}>{PATENT.answer}</p>
        <p className={s.note}>{PATENT.answerNote}</p>
        <p className={s.note}><b>Vision.</b> {PATENT.vision}</p>
        <p className={s.note}><b>Search.</b> {PATENT.routing}</p>
        <Inspect tab="patent" rows={PATENT.inspect} />
      </div>
    </div>
  );
}

function Finance() {
  return (
    <div className={s.stack}>
      <p className={s.title}>{FINANCE.title}</p>
      <p className={s.equation}>{FINANCE.equation}</p>
      <div className={s.turn} data-locator="">
        <Sourced surface={FINANCE.surface}>
          <div className={s.paper}>
            <span className={s.plate}>
              <Picture image={FINANCE.crop} alt={FINANCE.alt} />
              <Marks image={FINANCE.crop} boxes={FINANCE.marks} />
            </span>
          </div>
        </Sourced>
      </div>
      <dl className={s.rows}>
        {FINANCE.lines.map((line) => (
          <div key={line.label} className={s.line}>
            <dt>{line.label}</dt>
            <dd className={s.value}>{line.value}</dd>
          </div>
        ))}
      </dl>
      <p className={s.note}>{FINANCE.note}</p>
      <Inspect tab="finance" rows={FINANCE.inspect}>
        <Sourced surface={FINANCE.pageSurface}>
          <div className={s.paper}><Picture image={FINANCE.page} alt={`${FINANCE.alt}, whole page`} /></div>
        </Sourced>
      </Inspect>
    </div>
  );
}

const SYSTEM_CLASS = [s.y1, s.y2, s.y3, s.y4];
const SYSTEM_LABEL_CLASS = [s.m1, s.m2, s.m3, s.m4];
const SUMMARY_CLASS = [s.n1, s.n2, s.n3, s.n4];

function Memory() {
  return (
    <div className={s.stack}>
      <p className={s.title}>{MEMORY.title}</p>
      <p className={s.equation}>{MEMORY.score}</p>
      <div className={s.matrix}>
        {SYSTEMS.map((system, i) => (
          <input key={system.id} type="radio" name="proof-system" id={`proof-system-${system.id}`} className={`${s.hiddenInput} ${SYSTEM_CLASS[i]}`} defaultChecked={i === 0} />
        ))}
        <div className={s.systems}>
          {SYSTEMS.map((system, i) => (
            <label key={system.id} htmlFor={`proof-system-${system.id}`} className={`${s.chip} ${SYSTEM_LABEL_CLASS[i]}`}>
              {system.name} · {system.misses}
            </label>
          ))}
        </div>
        {SYSTEMS.map((system, i) => (
          <p key={system.id} className={`${s.summary} ${SUMMARY_CLASS[i]}`}>
            <b>{system.name}: {system.misses} misses.</b> {system.condition}
          </p>
        ))}
        <div className={s.dots} aria-hidden="true">
          {DOT_TIERS.map((tier, i) => <span key={i} className={s.dot} data-tier={tier || undefined} />)}
        </div>
      </div>
      <p className={s.note}>{MEMORY.note}</p>
      <p><a className={s.link} href={MEMORY.missesHref}>{MEMORY.missesLabel} →</a></p>
      <Inspect tab="memory" rows={MEMORY.inspect} />
    </div>
  );
}

const VIEWS = [
  { id: "redline", label: "Redline" },
  { id: "before", label: "Before" },
  { id: "after", label: "After" },
] as const;
const VIEW_CLASS = [s.v1, s.v2, s.v3];
const VIEW_LABEL_CLASS = [s.w1, s.w2, s.w3];
const BODY_CLASS = [s.b1, s.b2, s.b3];

function Clause({ view }: { view: (typeof VIEWS)[number]["id"] }) {
  return REDLINE.segments.map((segment, i) => {
    if (typeof segment === "string") return segment;
    if (view === "before") return <span key={i}>{segment.was}</span>;
    if (view === "after") return <span key={i}>{segment.now}</span>;
    return (
      <span key={i} className={s.change}>
        <del className={s.del}>{segment.was}</del> <ins className={s.ins}>{segment.now}</ins>
      </span>
    );
  });
}

function Redline() {
  return (
    <div className={s.stack}>
      <p className={s.synthetic}>{SYNTHETIC_LABEL}</p>
      <p className={s.title}>{REDLINE.title}</p>
      <div className={s.card}>
        <p className={s.cardTitle}>{REDLINE.cardTitle}</p>
        <p className={s.clauseHead}>{REDLINE.heading}</p>
        {VIEWS.map((view, i) => (
          <input key={view.id} type="radio" name="proof-view" id={`proof-view-${view.id}`} className={`${s.hiddenInput} ${VIEW_CLASS[i]}`} defaultChecked={i === 0} />
        ))}
        <div className={s.systems}>
          {VIEWS.map((view, i) => (
            <label key={view.id} htmlFor={`proof-view-${view.id}`} className={`${s.chip} ${VIEW_LABEL_CLASS[i]}`}>{view.label}</label>
          ))}
        </div>
        {VIEWS.map((view, i) => (
          <p key={view.id} className={`${s.clause} ${BODY_CLASS[i]}`} data-view={view.id}><Clause view={view.id} /></p>
        ))}
      </div>
      <p className={s.command}><code>{REDLINE.command}</code></p>
      <p className={s.note}>{REDLINE.commandNote}</p>
      <Inspect tab="redline" rows={REDLINE.inspect} />
    </div>
  );
}

const PANELS: Record<TabId, () => ReactNode> = { apple: Apple, patent: Patent, finance: Finance, memory: Memory, redline: Redline };

export function ProofStage({ action }: { action: { href: string } }) {
  return (
    <div className={s.root} data-proof-stage="">
      <div className={s.tabs} role="group" aria-label="Proof traces">
        {TABS.map((tab, i) => (
          <input key={tab.id} type="radio" name="proof-tab" id={`proof-tab-${tab.id}`} className={`${s.hiddenInput} ${TAB_CLASS[i]}`} defaultChecked={i === 0} data-proof-tab={tab.id} />
        ))}
        <div className={s.tabList}>
          {TABS.map((tab, i) => (
            <label key={tab.id} htmlFor={`proof-tab-${tab.id}`} className={`${s.tab} ${LABEL_CLASS[i]}`}>
              {tab.label}
              <small className={s.tabHint}>{tab.hint}</small>
            </label>
          ))}
        </div>
        {TABS.map((tab, i) => {
          const Panel = PANELS[tab.id];
          return (
            <section key={tab.id} className={`${s.panel} ${PANEL_CLASS[i]}`} aria-label={tab.label} data-proof-panel={tab.id}>
              <Panel />
            </section>
          );
        })}
      </div>
      <div className={s.cta} data-proof-cta="">
        <p className={s.ctaLead}>{SOFT_CTA.lead}</p>
        <Link className={s.link} href={action.href as Route} prefetch={false} data-analytics="proof-soft-cta">{SOFT_CTA.primary} →</Link>
        <Link className={s.link} href={SOFT_CTA.secondaryHref as Route} prefetch={false}>{SOFT_CTA.secondary} →</Link>
      </div>
    </div>
  );
}
