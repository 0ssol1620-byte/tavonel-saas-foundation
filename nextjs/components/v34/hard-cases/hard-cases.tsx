"use client";

import Link from "next/link";
import type { Route } from "next";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { FINANCE_CASE, MEMORY_CASE, PATENT_CASE, financeCheck, millions } from "@/lib/hardest-cases";
import s from "./hard-cases.module.css";

/**
 * The three recorded cases of /benchmarks/cases as one tabbed block, each with one thing to try.
 * Every quote, figure and verdict comes from lib/hardest-cases.ts. The server renders every panel
 * and every state; tabs and switches hide the inactive ones only after hydration, so without
 * JavaScript all of it reads top to bottom. No autoplay and no timers.
 */

const TABS = [
  { id: "patent", label: "Patent drawing", hint: "Text is missing" },
  { id: "finance", label: "Balance sheet", hint: "Graders disagree" },
  { id: "memory", label: "Head count", hint: "The answer changed" },
] as const;

type Option = { id: string; label: string; view: ReactNode };

/** Two buttons over two views. Without JavaScript the buttons are hidden and both views show. */
function Switch({ label, options, ready }: { label: string; options: readonly [Option, Option]; ready: boolean }) {
  const [picked, setPicked] = useState(options[0].id);
  return (
    <div className={s.switch}>
      {ready ? (
        <div role="group" aria-label={label} className={s.options}>
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              className={s.option}
              aria-pressed={option.id === picked}
              data-option={option.id}
              onClick={() => setPicked(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}
      <div aria-live="polite" className={s.views}>
        {options.map((option) => (
          <div key={option.id} className={s.view} data-view={option.id} hidden={ready && option.id !== picked}>
            {ready ? null : <p className={s.viewName}>{option.label}</p>}
            {option.view}
          </div>
        ))}
      </div>
    </div>
  );
}

function Numerals({ shown }: { shown: boolean }) {
  return (
    <ul className={s.numerals} data-shown={shown ? "" : undefined} aria-label={shown ? "Reference numerals" : "Reference numerals, all missing from the OCR text"}>
      {PATENT_CASE.numerals.map((numeral) => (
        <li key={numeral} className={s.numeral}>
          {shown ? numeral : "?"}
        </li>
      ))}
    </ul>
  );
}

/** The recorded OCR lines. A markdown image line is named in words, so it cannot read as a failed image on this page. */
function OcrOutput() {
  return (
    <pre className={s.output}>
      {PATENT_CASE.ocrOutput.split("\n").map((line) =>
        line.startsWith("![") ? (
          <span key={line} className={s.placeholder}>Raw OCR placeholder: an image, with no text read from it</span>
        ) : (
          `${line}\n`
        ),
      )}
    </pre>
  );
}

function Patent({ ready }: { ready: boolean }) {
  return (
    <Switch
      ready={ready}
      label="Patent drawing: which side to read"
      options={[
        {
          id: "ocr",
          label: "What OCR returned",
          view: (
            <>
              <OcrOutput />
              <Numerals shown={false} />
              <p className={s.note}>The drawing came back as one image placeholder. None of the callout numbers reached the text.</p>
            </>
          ),
        },
        {
          id: "key",
          label: "What the drawing prints",
          view: (
            <>
              <Numerals shown />
              <p className={s.answer}>{PATENT_CASE.answerKey}</p>
              <p className={s.note}>This is the benchmark&rsquo;s answer key, not model output.</p>
              <p className={s.note}><b>Vision.</b> {PATENT_CASE.vision}</p>
              <p className={s.note}><b>Routing.</b> {PATENT_CASE.routing}</p>
            </>
          ),
        },
      ]}
    />
  );
}

function Finance({ ready }: { ready: boolean }) {
  const c = FINANCE_CASE;
  const math = financeCheck();
  return (
    <>
      <dl className={s.lines}>
        <div className={s.line}>
          <dt>Property, plant and equipment</dt>
          <dd className={s.value}>{millions(c.gross)}</dd>
        </div>
        <div className={s.line}>
          <dt>Less: accumulated depreciation</dt>
          <dd className={s.value}>({millions(c.depreciation)})</dd>
        </div>
        <div className={s.line}>
          <dt>Net, as printed</dt>
          <dd className={`${s.value} ${s.mint}`}>{millions(c.net)}</dd>
        </div>
      </dl>
      <p className={s.answer}>{c.answer}</p>
      <p className={s.note}>The answer key says {c.gold}. How would you read it?</p>
      <Switch
        ready={ready}
        label={`How to read the answer key ${c.gold}`}
        options={[
          {
            id: "one",
            label: "Trailing zero is formatting",
            view: (
              <p className={s.verdict} data-result="pass">
                <b>Passes.</b> The key means ${math.oneDecimal}B, and the filed figure rounds to ${math.oneDecimal}B.
              </p>
            ),
          },
          {
            id: "two",
            label: "It is a second decimal",
            view: (
              <p className={s.verdict} data-result="fail">
                <b>Fails.</b> The filed figure rounds to ${math.twoDecimals}B, which is ${math.gapMillions}M (
                {math.gapPercent}%) above {c.gold}.
              </p>
            ),
          },
        ]}
      />
      <ul className={s.judges} aria-label="Recorded grader verdicts">
        {c.verdicts.map((row) => (
          <li key={row.judge} className={s.judge} data-verdict={row.verdict}>
            <span>{row.judge}</span>
            <b className={s.grade}>{row.verdict}</b>
          </li>
        ))}
      </ul>
    </>
  );
}

/** `used` marks the turns the answer rests on. */
function Turns({ used }: { used: readonly number[] }) {
  return (
    <ol className={s.turns}>
      {MEMORY_CASE.turns.map((turn, i) => (
        <li key={turn.quote} className={s.turn} data-used={used.includes(i) ? "" : undefined}>
          <p className={s.turnMeta}>
            <time dateTime={turn.date}>{turn.date}</time> · {turn.note}
            {used.includes(i) ? <b> · used</b> : null}
          </p>
          <q>{turn.quote}</q>
        </li>
      ))}
    </ol>
  );
}

function Memory({ ready }: { ready: boolean }) {
  const c = MEMORY_CASE;
  return (
    <Switch
      ready={ready}
      label="Head count: which question to ask"
      options={[
        {
          id: "asked",
          label: "A role in the history",
          view: (
            <>
              <p className={s.note}>{c.question}</p>
              <Turns used={[1, 2]} />
              <p className={s.answer}>{c.answer}</p>
            </>
          ),
        },
        {
          id: "absent",
          label: "A role that never appears",
          view: (
            <>
              <p className={s.note}>{c.abstention.question}</p>
              <p className={s.verdict} data-result="abstain"><b>Abstained: insufficient evidence.</b></p>
              <p className={s.answer}>{c.abstention.answer}</p>
            </>
          ),
        },
      ]}
    />
  );
}

const CASES = {
  patent: {
    data: PATENT_CASE,
    status: PATENT_CASE.status,
    run: PATENT_CASE.run,
    Body: Patent,
  },
  finance: {
    data: FINANCE_CASE,
    status: "Figure matches the filing; graders disagree with the answer key",
    run: "Claude Opus 5.6 was handed the benchmark's evidence page directly. No document search, and not the hosted product.",
    Body: Finance,
  },
  memory: {
    data: MEMORY_CASE,
    status: "Recorded: answered, and graded correct by GPT-4o (2024-08-06)",
    run: "An offline retrieval harness picked chat sessions and Claude Opus 5.6 answered from them. Not the hosted product.",
    Body: Memory,
  },
} as const;

export function HardCases() {
  const id = useId();
  const [active, setActive] = useState(0);
  const [ready, setReady] = useState(false);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => setReady(true), []);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const target =
      event.key === "ArrowRight" ? active + 1
      : event.key === "ArrowLeft" ? active - 1
      : event.key === "Home" ? 0
      : event.key === "End" ? TABS.length - 1
      : null;
    if (target === null) return;
    event.preventDefault();
    const next = (target + TABS.length) % TABS.length;
    setActive(next);
    tabs.current[next]?.focus();
  };

  return (
    <div className={s.root} data-hard-cases="">
      {ready ? (
        <div role="tablist" aria-label="Hard cases" className={s.tablist}>
          {TABS.map((tab, i) => (
            <button
              key={tab.id}
              ref={(el) => { tabs.current[i] = el; }}
              id={`${id}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={i === active}
              aria-controls={`${id}-panel-${tab.id}`}
              tabIndex={i === active ? 0 : -1}
              className={s.tab}
              data-case-tab={tab.id}
              onClick={() => setActive(i)}
              onKeyDown={onKeyDown}
            >
              {tab.label}
              <small className={s.tabHint}>{tab.hint}</small>
            </button>
          ))}
        </div>
      ) : null}
      {TABS.map((tab, i) => {
        const { data, status, run, Body } = CASES[tab.id];
        return (
          <section
            key={tab.id}
            id={`${id}-panel-${tab.id}`}
            role={ready ? "tabpanel" : undefined}
            aria-labelledby={ready ? `${id}-tab-${tab.id}` : `${id}-head-${tab.id}`}
            hidden={ready && i !== active}
            className={s.panel}
            data-case-panel={tab.id}
          >
            <div className={s.intro}>
              <p className={s.meta}>{"dataset" in data ? `${data.dataset} · ` : null}{data.source}</p>
              <h3 className={s.headline} id={`${id}-head-${tab.id}`}>{data.headline}</h3>
              {tab.id === "memory" ? null : <p className={s.note}>{data.question}</p>}
              <p className={s.status} data-tone={tab.id === "memory" ? "recorded" : "open"}>{status}</p>
              <p className={s.meta}><b>What was run.</b> {run}</p>
              <details className={s.meta}>
                <summary className={s.recordSummary}>Case ID</summary>
                <code>{data.id}</code>
              </details>
            </div>
            <div className={s.stage}>
              <Body ready={ready} />
            </div>
          </section>
        );
      })}
      <p className={s.foot}>
        <span>Picked because they are hard. They are not a sample and do not measure accuracy.</span>
        <Link className={s.link} href={"/benchmarks/cases" as Route} prefetch={false}>Read all three in full →</Link>
      </p>
    </div>
  );
}
