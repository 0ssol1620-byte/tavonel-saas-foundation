





import "@/app/tavonel-public.css";
import "@/app/tavonel-stories.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";
import Link from "next/link";
import type { Route } from "next";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { PublicSitePage } from "@/components/public-site-chrome";
import { TrustNext } from "@/components/trust-next";
import { OwnFilesCta } from "@/components/own-files-cta";
import {
  BENCHMARK_FAMILIES,
  NORTH_STAR,
  RECEIPT_FIELDS,
  qualifiedBenchmarkRecords,
} from "@/lib/benchmark-registry";
import { E2eResults } from "./e2e-results";
import { BenchmarksOverview } from "./overview";
import { LmeCompetitorChart } from "./lme-chart";
import { RESULT_BOARDS, gdpPacketSummary } from "@/lib/e2e-results";
import { Subnav } from "./leaderboard";
import { LME_MISSES_HREF } from "@/lib/v34/home-benchmarks";
import { jsonLdHtml } from "@/lib/structured-data";
import styles from "./benchmarks.module.css";
import overview from "./overview.module.css";

const ORIGIN = "https://tavonel.com";

/*
  The result rows of our own runs, as the page prints them. The one file the site serves is named as
  the distribution. No licence and no publication date are stated, because none has been set.
*/
function benchmarksDataset() {
  return {
    "@context": "https://schema.org",
    "@type": "Dataset",
    name: "TAVONEL C-1 benchmark results",
    description:
      "Scores from TAVONEL's own internal runs on public and internal benchmarks, each with its count, grader and conditions. Not qualified results and not a ranking; only the LongMemEval-S misses are downloadable.",
    url: `${ORIGIN}/benchmarks`,
    creator: { "@id": `${ORIGIN}/#organization` },
    variableMeasured: RESULT_BOARDS.flatMap((board) =>
      board.groups.flatMap((group) => group.rows)
        .filter((row) => row.ours && !row.secondary)
        .map((row) => ({
          "@type": "PropertyValue",
          name: `${board.title}: ${row.name}`,
          value: row.value,
          unitText: "percent",
          description: `${row.passed}/${row.total}. ${row.detail}`,
        }))),
    distribution: {
      "@type": "DataDownload",
      name: "LongMemEval-S misses",
      encodingFormat: "application/json",
      contentUrl: `${ORIGIN}${LME_MISSES_HREF}`,
    },
  };
}

export const viewport = routeViewport("/benchmarks");

export const metadata = {
  ...pageMetadata({
    title: "Knowledge compilation benchmark and receipts — Tavonel C-1",
    description:
      "Tavonel C-1 benchmark results with counts, readers, judges and dates, plus the benchmark protocol and receipt requirements.",
    canonical: "/benchmarks",
  }),
  robots: { index: true, follow: true },
};

/*
  The four rules, stated as what they do to a record rather than as principles.

  /research states the same four as a way of working. Here each one is also a branch in
  validateBenchmarkReceipt, so the wording names the check.
*/
const QUALIFICATION = [
  [
    "Freeze the configuration",
    "Model id, revision, input mode, prompt and run configuration are pinned before the run and recorded as digests. A run whose prompt was edited while it was running is one run of two configurations, and is comparable to neither.",
  ],
  [
    "Publish the denominator",
    "The record names the population it was measured over, and so does every individual metric. The same percentage over a whole corpus and over the subset that failed are two different findings that look identical without it.",
  ],
  [
    "Keep the complete result in the receipt",
    "A qualified result comes with a downloadable receipt that holds its complete per-category result, so its figure can be checked against the whole run it came from.",
  ],
  [
    "Reproduce before comparing",
    "Someone else's published score is recorded as theirs, with the source, and is never restated as something we measured. A comparison waits for a run executed here under the frozen configuration above.",
  ],
] as const;

/*
  BA-093. The five things that have to be true of a record before its figure may be read as a
  result -- which is what a buyer needs from this section. The twenty-one-field schema behind
  them is still published, one click down, because a protocol page that hides its own contract
  is worth less than one that prints it; what changed is which of the two is the section and
  which is the detail.

  Each of these is a group of `RECEIPT_FIELDS` rather than a new claim, so the fold below is the
  same list stated field by field.
*/
const READING_A_NUMBER = [
  [
    "A configuration nobody could edit mid-run",
    "The model, its revision, the input mode, the prompt and the run configuration are recorded as digests taken before the run started.",
  ],
  [
    "A denominator",
    "The record names the population the run covered, and so does every individual metric on it.",
  ],
  [
    "The raw predictions",
    "The corpus and the run's own output are bound by digest, so the scoring can be repeated by someone who does not trust ours.",
  ],
  [
    "A price snapshot",
    "Cost per page means nothing without the prices it was computed at, on the date it was computed.",
  ],
  [
    "The complete result",
    "Every category the run covered is in its receipt, not only the figure quoted on a page.",
  ],
] as const;

/*
  BA-094. Our internal metric identifiers, normalised for a reader.

  The chip rows printed the registry's own strings, which put four casings in one line -- VRAM
  shouting, `bbox` an internal coordinate name, the rest lowercase words -- used a slash for both
  "per" and "or", and left p50 / p95 as percentiles of nothing stated. Only the identifiers are
  mapped; a metric already written in English passes through, so the registry stays the one list
  and this is a rendering decision rather than a second vocabulary.
*/
const METRIC_LABEL: Record<string, string> = {
  /*
    Three of these normalise away the word "accuracy", which the constitution does not let this
    site use for a completion or a similarity figure and which three registry identifiers still
    spell. "text accuracy" is a similarity to a reference transcription, "bbox" is whether a
    region landed where the ground truth puts it, and "point-in-time accuracy" is whether an
    answer matches what was true on a date. Each label now names what is measured; the registry
    keeps its identifiers, because renaming a metric there would move what the validator checks.
  */
  "text accuracy": "text fidelity to the source",
  bbox: "region placement",
  "bbox correctness": "region correctness",
  "point-in-time accuracy": "point-in-time correctness",
  VRAM: "GPU memory",
  "hallucination / omission": "hallucinated and omitted content",
  "source change → active world p50 / p95": "median and 95th-percentile time from source change to Active World",
  "cost / 1,000 pages": "cost per 1,000 pages",
  "cost / changed semantic unit": "cost per changed semantic unit",
  "selective vs full equivalence": "equivalence with a full rebuild",
  "Source change → Active World p95": "95th-percentile time from source change to Active World",
};

const metricLabel = (metric: string) => METRIC_LABEL[metric] ?? metric;

const GDP_PDF_RESULT = gdpPacketSummary();

const GDP_PDF_ARMS = [
  [
    "Native PDF",
    "The provider receives the native PDF and the benchmark prompt, with no added context.",
    "Run completed",
  ],
  [
    "Compiled context",
    "The same native PDF and prompt are paired with TAVONEL's sealed compiled context. This is the primary comparison with Native PDF.",
    "Run completed",
  ],
  [
    "Fixed retrieval",
    "The same compiled corpus is queried through a fixed embedder and reranker, then cited evidence is passed to the same target model.",
    "Not run",
  ],
  [
    "Adaptive routing",
    "The same corpus and query pass through a sealed eligible routing policy. The receipt records the chosen candidate and, where available, its control counterfactual or shadow run.",
    "Not run",
  ],
] as const;

export default function BenchmarksPage() {
  const records = qualifiedBenchmarkRecords();

  return (
    <PublicSitePage template="T5" path="/benchmarks">
      <BreadcrumbJsonLd trail={[{ name: "Benchmarks", path: "/benchmarks" }]} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(benchmarksDataset()) }} />
      <section className={"scene doc " + styles.benchmarkScene}>
        <div className="shell">
          <div className="body">
            <div className="stack">
              <h1 className="document-title">How a compile is measured.</h1>
            </div>

            <div className="stack">
              <p className="lede">
                Results from our runs, each with its count and date and what was measured,
                followed by the protocol a qualified result has to meet.
              </p>

              <p className={styles.state}>
                The qualification contract defines what a knowledge-compilation result has to
                carry: a frozen configuration, corpus and output digests, a named denominator,
                the complete per-category result, and reproducible scoring material.
              </p>
              {/*
                B07's label is right that an absence with nothing said about it reads as an
                oversight. BA-072 is about how many times it was said: this exact sentence,
                ending on "no customer has given it", was printed on /benchmarks, /evidence and
                /reproducibility -- three pages volunteering that we have no customers, to a
                reader who had not asked and to no legal requirement.

                The policy stays, once, on /trust, written as a policy: customer names, figures
                and logos appear on this site only with that customer's written sign-off on the
                exact wording. What is gone is the count.
              */}

              <Subnav />

              <div id="overview" className={overview.anchor}>
                <BenchmarksOverview />
              </div>

              <div id="honesty-notes" className={overview.anchor}>
                <h2 className={styles.sectionTitle}>Results from our runs</h2>
                <p className={styles.para}>
                  Mint bars are our runs. Grey bars are figures other systems publish, under their
                  own readers, judges and evidence settings, so a longer bar is not by itself a
                  better system.
                </p>
                <p className={styles.para}>
                  These are internal runs, and none is yet a qualified result under the rules further down.
                  Each row of ours names how it was scored: by a judge model other than the reader, by the
                  reader&rsquo;s own model, by rules, or on retrieval alone. It also says whether it is
                  held-out. One partial file is published so far: the 13 LongMemEval-S questions the gpt-4o
                  judge marked wrong, each with the expected answer and ours. Complete downloadable receipts
                  are not yet available. The published figures beside our rows are context, not a comparison
                  under those rules.
                </p>
              </div>
              <div id="results" className={overview.anchor}>
                <E2eResults />
              </div>

              <h2 className={styles.sectionTitle}>The eight metric families</h2>
              <div className="tiles">
                {BENCHMARK_FAMILIES.map((family) => (
                  <article className="tile" key={family.id}>
                    <h3>{family.label}</h3>
                    <p>{family.definition}</p>
                    {/*
                      BA-094. The chip row printed our internal metric identifiers: four casings
                      in one line (VRAM shouting, bbox an internal coordinate name, the rest
                      lowercase words), a slash doing duty as both "per" and "or", and p50 / p95
                      with nothing saying what they are percentiles of. `METRIC_LABEL` normalises
                      the ones that were identifiers and leaves the ones that were already
                      English alone.
                    */}
                    {/*
                      BQ-112. A list of metrics is a list, not a middot-joined mono string.

                      Four to six names in 10px tracked mono joined by " · " read as one machine
                      identifier at a glance, and 10px is under the type floor. They are the
                      family's members, so they are a `<ul>` in sans -- and a screen reader
                      announces "list, five items" rather than one long sentence whose separators
                      it does not speak.

                      The row says "render metrics as a real table" and this is deliberately not
                      one. What the row is against is the mono middot string, and a table here
                      would have two columns -- family and its metrics -- of which the second is
                      still a list of names, beside a definition that is a paragraph. At 390px it
                      would stack back into exactly these cards. The list is the table's honest
                      shape for this data; the divergence is on the record rather than silent.
                    */}
                    <ul className={styles.taxonomy}>
                      {family.metrics.map((metric) => <li key={metric}>{metricLabel(metric)}</li>)}
                    </ul>
                  </article>
                ))}
              </div>

              <h2 id="methodology" className={`${styles.sectionTitle} ${overview.target}`}>What a result has to carry</h2>
              {/*
                BA-093. Twenty-one rows of our internal receipt schema, field by field, in
                tracked uppercase mono, as the largest section of the page. A buyer arriving
                where they expected results read a process vocabulary instead, and a competitor
                read exactly how we structure evidence.

                What a reader needs is the rule, so the five rules are the section. The field
                list is not deleted -- it is the checkable half, and a protocol page that hides
                its own contract is worth less -- it is folded, for the reader who came to hold
                us to it. The audit proposed moving the full list to /docs; there is no receipt
                schema section in `lib/docs-content.ts` to move it to, so it stays here behind
                one click and the move is a cross-lane request to docs-developers-ko.
              */}
              <p className={styles.para}>
                Five things have to be true of a record before its figure may be read as a result.
              </p>
              <div className="chain">
                {READING_A_NUMBER.map(([title, body]) => (
                  <article className="link" key={title}>
                    <h3>{title}</h3>
                    <p>{body}</p>
                  </article>
                ))}
              </div>
              <details className="status-fold">
                <summary>The complete receipt schema</summary>
                <p className={styles.para}>
                  A record missing a digest, or missing the population a rate was measured over,
                  is refused by the build rather than rendered with a blank cell. These are the
                  fields the validator checks.
                </p>
                <dl className={styles.receipt}>
                  {RECEIPT_FIELDS.map((field) => (
                    <div className={styles.receiptRow} key={field.key}>
                      <dt>
                        {field.label}
                        {field.kind === "digest" ? <em>sha256</em> : null}
                      </dt>
                      <dd>{field.pins}</dd>
                    </div>
                  ))}
                </dl>
              </details>

              <h2 className={styles.sectionTitle}>Qualification rules</h2>
              <div className="chain">
                {QUALIFICATION.map(([title, body]) => (
                  <article className="link" key={title}>
                    <h3>{title}</h3>
                    <p>{body}</p>
                  </article>
                ))}
              </div>

              <h2 className={styles.sectionTitle}>North Star metric</h2>
              <div className={styles.north}>
                {/*
                  BA-077. The label read "DEFINITION · NO VALUE PUBLISHED ON THIS DEPLOYMENT",
                  so the closing statement of the page that says what we optimise for carried a
                  notice, in tracked uppercase, that we have no number for it -- and brought
                  back "this deployment" while doing it. The label's job is to say that this is
                  a definition, which the one word "Definition" does. An absent value is already
                  evident from the absence of a value. (type-02 later took the caps off the label
                  as well: it is a kicker, and a kicker is sentence case.)
                */}
                <p className={styles.northMark}>Definition</p>
                <h3>{NORTH_STAR.name}</h3>
                <p>{NORTH_STAR.definition}</p>
                <p className={styles.northMark}>Supporting metrics</p>
                <ul className={styles.supporting}>
                  {NORTH_STAR.supporting.map((metric) => <li key={metric}>{metricLabel(metric)}</li>)}
                </ul>
              </div>

              {/*
                The results table exists only when there is a qualified record. The evaluation
                design above carries no score and does not need a placeholder table.
              */}
              {records.length > 0 ? (
                <>
                  <h2 className={styles.sectionTitle}>Results</h2>
                  {records.map((record) => (
                    <div className={styles.resultsScroll} key={record.runReceiptDigest}>
                      <table className={styles.results}>
                        <caption>
                          {record.datasetName} {record.datasetVersion} · {record.modelId} @{" "}
                          {record.modelRevision} · {record.date} · run receipt {record.runReceiptDigest}
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">Metric</th>
                            <th scope="col">Family</th>
                            <th scope="col">Value</th>
                            <th scope="col">Measured over</th>
                          </tr>
                        </thead>
                        <tbody>
                          {record.metrics.map((metric) => (
                            <tr key={`${metric.family}-${metric.name}`}>
                              <th scope="row">{metric.name}</th>
                              <td>{metric.family.replace("_", " ")}</td>
                              <td className={styles.value}>{metric.value} {metric.unit}</td>
                              <td className={styles.denominator}>
                                {metric.denominator.count.toLocaleString("en-US")} {metric.denominator.population}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </>
              ) : null}

              <h2 className={styles.sectionTitle}>Archive and transparency</h2>
              <p className={styles.para}>
                Earlier measurements, kept as they were published, including a baseline test with no measured gain.
              </p>

              <h2 className={styles.sectionTitle}>LongMemEval-S, retrieval stage</h2>
              <p className={styles.para}>
                An earlier run of the retrieval stage alone: whether the sessions that hold the
                answer were among the five selected. It is a different unit from the end-to-end
                figures above.
              </p>
              <LmeCompetitorChart />

              <h2 className={styles.sectionTitle}>GDP.pdf evaluation design</h2>
              <p className={styles.para}>
                GDP.pdf is a public set of 100 held-out tasks across ten professional domains. We
                have published the PDF-alone and PDF-plus-compiled-context arms with their actual
                conditions and deviations. Fixed retrieval and adaptive routing remain unrun; the
                four-arm design is not a completed benchmark or a leaderboard score.
              </p>
              <p className={styles.para}>
                Review the{" "}
                <a href="https://surgehq.ai/benchmarks/gdp-pdf">GDP.pdf benchmark</a>{" "}
                and the <a href="https://github.com/surge-ai/gdp-pdf">reference harness</a>.
              </p>
              <p className={styles.para}>
                The figures below are the baseline for version 1 of the compiled context packet. No run
                of a later version is published here. How the rates were read is in the{" "}
                <Link href={"/journal/research" as Route}>forensic note</Link>.
              </p>
              <p className={styles.para} data-gdp-result="true">{GDP_PDF_RESULT}</p>
              <div className="chain">
                {GDP_PDF_ARMS.map(([title, body, state]) => (
                  <article className="link" key={title}>
                    <span className="st">{state}</span>
                    <h3>{title}</h3>
                    <p>{body}</p>
                  </article>
                ))}
              </div>

              {/*
                BA-095. Two ghosts in their own mono-labelled row, immediately above a TrustNext
                rendering the page's only filled button: three buttons where there is one next
                step. Both destinations are in the cross-link row below.

                BA-088. The four cross-links the deleted template sentence carried.
              */}
              <p className="fine">
                <b>Also in the trust case:</b>{" "}
                <Link href={"/research/notes" as Route}>Research notes</Link> ·{" "}
                <Link href={"/evidence" as Route}>Evidence</Link> ·{" "}
                <Link href={"/reproducibility" as Route}>Reproducibility</Link> ·{" "}
                <Link href={"/research" as Route}>Research</Link> ·{" "}
                <Link href={"/trust" as Route}>Trust</Link>
              </p>
            </div>
            {/* Conversion pass 2026-11-09: the page's one filled action is the start below, so the next trust step is quiet (BA-097). */}
            <TrustNext from="/benchmarks" heading="h2" emphasis="quiet" />
            <OwnFilesCta />
          </div>
        </div>
      </section>
    </PublicSitePage>
  );
}
