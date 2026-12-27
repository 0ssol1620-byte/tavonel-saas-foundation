"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import OriginalSourcePage from "@/components/world-visual/original-source-page";
import { sourcePageQualifier } from "@/lib/source-page-rasters";
import { EXPLORE_COPY, answerSegments, citedRegionIds, quotedWindow, tableRows, type ExploreAnswerView, type ExploreTechnicalRecord } from "@/lib/explore-story";
import type { VisualWorldModel } from "@/lib/visual-world-model";
import { ACCESS_CTA, SELF_SERVE_CTA, type SiteLink } from "@/lib/site-navigation";
import { STATE_WORD } from "./parallel-view";
import styles from "./evidence-workbench.module.css";

/** A bounded artifact browser: filtering sample questions never pretends to run a live AI. */
export default function EvidenceWorkbench({ model, answers, technical, capturedOn, onOpenRegion, onRelations, onChanges, access = ACCESS_CTA, onAccess }: {
  model: VisualWorldModel; answers: ExploreAnswerView[]; technical: ExploreTechnicalRecord;
  capturedOn: string; onOpenRegion: (id: string, cited?: string[]) => void; onRelations: () => void; onChanges: () => void;
  access?: SiteLink; onAccess?: () => void;
}) {
  const [question, setQuestion] = useState(0);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"content" | "documents">("content");
  const [mobilePane, setMobilePane] = useState<"result" | "source">("result");
  const [regionId, setRegionId] = useState<string | null>(null);
  /*
    E1. On a phone the two panes are one at a time: tapping a citation hides the answer the reader was
    on and shows the source, and the page got shorter under them, which left the viewport on whatever
    was below (the proof journey and the closing action). The pane switcher is what the source opens
    under, so it is brought to the top of the page, under the sticky site bar. Only where the switcher
    is drawn (the single-pane layout), instantly (the root's `scroll-behavior: smooth` would make
    `"auto"` glide), and focus stays where it was.
  */
  const switcher = useRef<HTMLDivElement>(null);
  const arrivingAtSource = useRef(false);
  useEffect(() => {
    if (!arrivingAtSource.current || mobilePane !== "source") return;
    arrivingAtSource.current = false;
    if (switcher.current && switcher.current.offsetParent !== null) switcher.current.scrollIntoView({ block: "start", behavior: "instant" });
  }, [mobilePane]);
  useEffect(() => {
    const restore = () => {
      const raw = new URLSearchParams(window.location.search).get("question");
      const value = raw !== null && /^\d+$/.test(raw) ? Number(raw) : 0;
      setQuestion(value < answers.length ? value : 0);
      setRegionId(null);
    };
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [answers.length]);
  const answer = answers[question];
  const regions = useMemo(() => model.evidence.filter(region => answer?.regions.some(citation => citation.evidenceId === region.id)), [model.evidence, answer]);
  const active = regions.find(region => region.id === regionId) ?? regions[0];
  /*
    E9. The citation selected below lights the words it supplied to the answer and, in the source
    passage, the same words, in one style. Both come from what is already on screen (`active`), found by
    `indexOf` and shown only if found, so no new state, handler or tab stop exists; a split that does
    not line up exactly is not drawn at all (see `answerSegments`).
  */
  const segments = answer?.status === "grounded" ? answerSegments(answer.answer, answer.regions) : null;
  const cite = active && segments ? answer?.regions.find(region => region.evidenceId === active.id) : undefined;
  const quoted = active && cite ? quotedWindow(active.excerpt, cite.excerpt) : null;
  const filtered = answers.map((item, index) => ({ item, index })).filter(({item}) => item.question.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  /* A typed filter that matches nothing hides the reading panes, so an earlier answer is never read as
     the result of these words. The selection is kept and comes back with the list. An artifact with no
     answers at all (no query) still draws the panes' own "nothing here" statements. */
  const noMatch = query !== "" && filtered.length === 0;
  function selectQuestion(index: number) {
    setQuestion(index); setRegionId(null); setMobilePane("result");
    const url = new URL(window.location.href);
    url.searchParams.set("question", String(index));
    window.history.pushState(null, "", url);
  }
  return <div className={styles.workbench} data-evidence-workbench="">
    {/* The tagline lives once, under the stage H1. This header is only the sample's scope; the filing count and manifest sit below the questions so the first question stays in view on a phone. */}
    <div className={styles.intro}>
      <p className={styles.eyebrow}>Public sample · Apple SEC filings</p>
      <p className={styles.scope}>Read-only sample · sources captured {capturedOn}</p>
    </div>
    <div className={styles.tabs} aria-label="Explore views">
      <button type="button" aria-pressed={tab === "content"} onClick={() => setTab("content")}>Content & evidence</button>
      <button type="button" aria-pressed={tab === "documents"} onClick={() => setTab("documents")}>Documents</button>
      <button type="button" onClick={onRelations}>Relations ↗</button>
      <button type="button" onClick={onChanges}>Changes ↗</button>
    </div>
    {tab === "documents" ? <section className={styles.documents} aria-label="Sample documents">
      <h2>The exact sources behind this sample</h2>
      <p>Page coverage describes where the compiler produced a region, not a completeness or accuracy score.</p>
      {technical.documents.map(document => <article key={document.documentId}>
        <div><strong>{document.filename}</strong><p>{document.form} · filed {document.filingDate}</p></div>
        <span>{document.compiledPageCount ?? "Unknown"} / {document.pageCount} pages with evidence regions</span>
      </article>)}
    </section> : <>
      <div className={styles.questionArea}>
        <label htmlFor="sample-question-filter">Find a sample question</label>
        <input id="sample-question-filter" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={EXPLORE_COPY.preparedFilter(answers.length)} aria-describedby="sample-question-scope" />
        <p id="sample-question-scope">Pick a prepared question to see its answer and source page. Typing your own question is not available in this public demo.</p>
        <div className={styles.questions} role="group" aria-label="Sample questions">
          {filtered.map(({item,index}) => <button key={item.question} type="button" aria-pressed={question === index} onClick={() => selectQuestion(index)}>{item.question}</button>)}
          {filtered.length === 0 ? <div className={styles.empty} role="status"><p><strong>No sample question matches.</strong> Clear the filter to read a prepared result.</p><button type="button" onClick={() => setQuery("")}>Show all questions</button></div> : null}
        </div>
      </div>
      {noMatch ? null : <><div className={styles.mobileTabs} ref={switcher} aria-label="Reading pane">
        <button type="button" aria-pressed={mobilePane === "result"} onClick={() => setMobilePane("result")}>Result</button>
        <button type="button" aria-pressed={mobilePane === "source"} onClick={() => setMobilePane("source")}>Source</button>
      </div>
      <div className={styles.reading} data-mobile-pane={mobilePane}>
        <article className={styles.result} aria-label="Selected sample answer">
          <header><span>Retrieved source passage</span><span className={styles.lifecycle}>{`${STATE_WORD.candidate} · inspect evidence`}</span></header>
          {answer ? <><h2>{answer.question}</h2>
            {answer.status === "grounded" ? <><blockquote data-evidence-inset="">{segments ? segments.map((part, index) => part.regionId === null ? tableRows(part.text) : <span key={index} data-answer-segment="" data-region-id={part.regionId} data-active={part.regionId === active?.id ? "1" : "0"}><span data-segment-text="">{tableRows(part.text)}</span></span>) : tableRows(answer.answer)}</blockquote>
              <p className={styles.answerNote}>Retrieval selected this quotation from the source. Check it on the cited page before relying on it.</p></>
              : <p className={styles.answerNote} role="status">{EXPLORE_COPY.askAbstentions[answer.reason]}</p>}
            <div className={styles.citations} aria-label="Source evidence">{regions.map(region => <button type="button" key={region.id} aria-pressed={active?.id === region.id} onClick={() => {setRegionId(region.id); arrivingAtSource.current = mobilePane !== "source"; setMobilePane("source");}}><span>{region.filename}</span><strong>Page {region.page} →</strong></button>)}</div>
          </> : <p>No prepared answer is available in this sample.</p>}
          {active ? <div className={styles.version}><span>Source version</span><details className={styles.hash}><summary title={active.sourceVersionId}><code>{active.sourceVersionId.length > 24 ? `${active.sourceVersionId.slice(0, 12)}…${active.sourceVersionId.slice(-6)}` : active.sourceVersionId}</code> full hash</summary><code>{active.sourceVersionId}</code></details><button type="button" onClick={() => onOpenRegion(active.id, citedRegionIds(answer))}>Open the full source page ↗</button><Link href={`/explore?act=evidence&evidence=${encodeURIComponent(active.id)}` as Route}>Permanent evidence link</Link></div> : <p role="status">No source region is available. Choose another sample question.</p>}
        </article>
        <aside className={styles.source} aria-label="Original source viewer">
          <header><span>{active ? sourcePageQualifier(active.representationKind) : "Source"}</span><span>{active ? `Page ${active.page}` : "Unavailable"}</span></header>
          {active ? <><OriginalSourcePage active={active} regions={regions} onSelectRegion={setRegionId} spotlight /><div className={styles.sourceExcerpt}><p>Source evidence · exact selected passage</p><blockquote data-evidence-inset="">{quoted && cite ? <>{tableRows(quoted[0])}<span data-quoted="">{tableRows(cite.excerpt)}</span>{tableRows(quoted[1])}</> : tableRows(active.excerpt)}</blockquote></div></> : <p>The sample has no source page for this answer.</p>}
        </aside>
      </div></>}
    </>}
    <p className={styles.boundary}>{technical.documents.length} public filings · Apple SEC documents · <Link href="/reproducibility">Reproducibility sample: three Korean DART pages</Link>.<br />This sample is compiled from Apple’s public SEC filings only: one issuer’s clean, English-language filings. <Link href="/sources">Supported scope</Link> · <Link href={access.href as Route} onClick={onAccess}>{access.href === SELF_SERVE_CTA.href ? "Start free with your documents" : "Contact us about your documents"}</Link></p>
  </div>;
}
