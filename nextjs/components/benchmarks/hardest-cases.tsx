import type { ReactNode } from "react";
import { FINANCE_CASE, MEMORY_CASE, PATENT_CASE, financeCheck, millions } from "@/lib/hardest-cases";
import styles from "./hardest-cases.module.css";

/*
  Three cases, each as two columns: where a shortcut breaks, and what was recorded. They are ordered
  by how far the record goes: a graded-correct answer, then split graders, then the case no run has
  answered end to end. Case IDs sit in a closed native <details>, not in the headings. A server
  component with no client script.
*/

type CaseProps = {
  slug: string;
  /** Case IDs, for tracing a card back to its record. */
  ids: readonly string[];
  source: string;
  headline: string;
  question: string;
  status: { tone: "recorded" | "open"; label: string };
  shortcutTitle: string;
  shortcut: ReactNode;
  traceTitle: string;
  trace: ReactNode;
  run: string;
  children?: ReactNode;
};

function Case(props: CaseProps) {
  const heading = `case-${props.slug}`;
  return (
    <article className={styles.case} aria-labelledby={heading} data-case={props.slug}>
      <header className={styles.head}>
        <p className={styles.meta}>{props.source}</p>
        <h2 className={styles.headline} id={heading}>{props.headline}</h2>
        <p className={styles.question}>{props.question}</p>
        <p className={styles.status} data-tone={props.status.tone}>{props.status.label}</p>
      </header>
      <div className={styles.columns}>
        <section className={styles.shortcut} aria-label={props.shortcutTitle}>
          <h3 className={styles.columnTitle}>{props.shortcutTitle}</h3>
          {props.shortcut}
        </section>
        <section className={styles.trace} aria-label={props.traceTitle}>
          <h3 className={styles.columnTitle}>{props.traceTitle}</h3>
          {props.trace}
        </section>
      </div>
      {props.children}
      <p className={styles.run}>
        <b>What was run.</b> {props.run}
      </p>
      <details className={styles.record}>
        <summary>{props.ids.length > 1 ? "Case IDs" : "Case ID"}</summary>
        <ul>
          {props.ids.map((id) => (
            <li key={id}>
              <code>{id}</code>
            </li>
          ))}
        </ul>
      </details>
    </article>
  );
}

/** The recorded OCR lines. A markdown image line is named in words, so it cannot read as broken markup. */
function OcrOutput() {
  return (
    <pre className={styles.output}>
      {PATENT_CASE.ocrOutput.split("\n").map((line) =>
        line.startsWith("![") ? (
          <span key={line} className={styles.placeholder}>[image placeholder: no text read from it]</span>
        ) : (
          <span key={line}>{line}{"\n"}</span>
        ),
      )}
    </pre>
  );
}

function PatentCase() {
  const c = PATENT_CASE;
  return (
    <Case
      slug="patent"
      ids={[c.id]}
      source={c.source}
      headline={c.headline}
      question={c.question}
      status={{ tone: "open", label: c.status }}
      shortcutTitle="Why OCR alone fails"
      shortcut={
        <>
          <p className={styles.text}>Everything OCR returned for this page:</p>
          <OcrOutput />
          <p className={styles.text}>
            The drawing came back as one image placeholder, so none of the callout numbers reached the text. Sending the
            page again turned upright did not change that.
          </p>
        </>
      }
      traceTitle="What a correct answer needs"
      trace={
        <>
          <p className={styles.text}>Printed on the drawing and absent from that page&rsquo;s text:</p>
          <ul className={styles.numerals}>
            {c.numerals.map((numeral) => (
              <li key={numeral}>{numeral}</li>
            ))}
          </ul>
          <p className={styles.answer}>{c.answerKey}</p>
          <p className={styles.text}>
            This is the benchmark&rsquo;s answer key, not model output. Reading it takes the page image: the text says
            nothing about which rolls are at the top of the drawing.
          </p>
          <p className={styles.text}><b>Vision.</b> {c.vision}</p>
          <p className={styles.text}><b>Routing.</b> {c.routing}</p>
        </>
      }
      run={c.run}
    />
  );
}

function FinanceCase() {
  const c = FINANCE_CASE;
  const math = financeCheck();
  return (
    <Case
      slug="finance"
      ids={[c.id]}
      source={`${c.dataset} · ${c.source}`}
      headline={c.headline}
      question={c.question}
      status={{ tone: "open", label: "Figure matches the filing; graders disagree with the answer key" }}
      shortcutTitle="Why one score misleads"
      shortcut={
        <>
          <p className={styles.text}>
            The answer key says <b>{c.gold}</b>. The same answer was graded by four judges:
          </p>
          <ul className={styles.verdicts}>
            {c.verdicts.map((row) => (
              <li key={row.judge} data-verdict={row.verdict}>
                <span>{row.judge}</span>
                <b>{row.verdict}</b>
              </li>
            ))}
          </ul>
        </>
      }
      traceTitle="Recorded answer"
      trace={
        <>
          <dl className={styles.lines}>
            <div>
              <dt>Property, plant and equipment</dt>
              <dd>{millions(c.gross)}</dd>
            </div>
            <div>
              <dt>Less: accumulated depreciation</dt>
              <dd>({millions(c.depreciation)})</dd>
            </div>
            <div>
              <dt>Property, plant and equipment, net</dt>
              <dd className={styles.mint}>{millions(c.net)}</dd>
            </div>
          </dl>
          <p className={styles.answer}>{c.answer}</p>
        </>
      }
      run="Claude Opus 5.6 was handed the benchmark's evidence page directly. No document search, and not the hosted product."
    >
      <details className={styles.math}>
        <summary>Check the math</summary>
        <div className={styles.mathBody}>
          <h4>Arithmetic and rounding</h4>
          <p>
            {millions(c.gross)} − {millions(c.depreciation)} = {millions(math.computed)}, the net line printed on the
            page. That is ${math.billions}B: ${math.oneDecimal}B to one decimal and ${math.twoDecimals}B to two.
          </p>
          <h4>Grader judgment</h4>
          <p>
            The key is written {c.gold}, which is ${math.gapMillions}M ({math.gapPercent}%) below the filed figure.
            Read the trailing zero as formatting and {c.gold} means ${math.oneDecimal}B, so the answer passes. Read it
            as a second decimal place and the answer fails. The arithmetic does not decide which; the grader does.
          </p>
        </div>
      </details>
    </Case>
  );
}

function MemoryCase() {
  const c = MEMORY_CASE;
  return (
    <Case
      slug="memory"
      ids={[c.id, c.abstention.id]}
      source={`${c.dataset} · ${c.source}`}
      headline={c.headline}
      question={c.question}
      status={{ tone: "recorded", label: "Recorded: answered, and graded correct by GPT-4o (2024-08-06)" }}
      shortcutTitle="Where one passage is not enough"
      shortcut={
        <>
          <ol className={styles.timeline}>
            {c.turns.map((turn) => (
              <li key={turn.quote}>
                <time dateTime={turn.date}>{turn.date}</time>
                <q>{turn.quote}</q>
                <span>{turn.note}</span>
              </li>
            ))}
          </ol>
          <p className={styles.text}>
            Both 4 and 5 appear on the first day, and 5 returns five months later with a different meaning. Picking one
            matching passage can give the wrong number for &ldquo;then&rdquo; or for &ldquo;now&rdquo;.
          </p>
        </>
      }
      traceTitle="Recorded answer"
      trace={
        <>
          <p className={styles.change}>
            <span>4</span>
            <span aria-hidden="true">→</span>
            <span className={styles.mint}>5</span>
            <span className={styles.changeLabel}>engineers, May to October 2023</span>
          </p>
          <p className={styles.answer}>{c.answer}</p>
        </>
      }
      run="An offline retrieval harness picked chat sessions and Claude Opus 5.6 answered from them. Not the hosted product."
    >
      <div className={styles.contrast}>
        <p className={styles.meta}>A paired history, asked about a role that never appears</p>
        <p className={styles.question}>{c.abstention.question}</p>
        <p className={styles.abstained}>Abstained: insufficient evidence</p>
        <p className={styles.answer}>{c.abstention.answer}</p>
      </div>
    </Case>
  );
}

export function HardestCases() {
  return (
    <div className={styles.cases}>
      <MemoryCase />
      <FinanceCase />
      <PatentCase />
    </div>
  );
}
