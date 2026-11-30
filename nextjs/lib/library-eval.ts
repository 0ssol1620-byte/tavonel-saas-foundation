/*
  W35-06: evaluation harness for purpose-first classification (U31 / U50).

  This file measures; it does not claim. The 500-document human-labelled gold set the acceptance criterion
  needs does not exist, so judgeAcceptance can only ever answer BLOCKED for a synthetic corpus or an
  incomplete gold set (GOLD_SET_REQUIREMENTS names the exact missing inputs). The math below is verified
  against hand-computed fixtures in library-eval.test.ts, nothing else.

  Definitions
    accepted     the system proposed labels with confidence (status "accepted"); other statuses abstain.
    coverage     accepted documents / ALL gold documents. Abstentions (uncertain, unknown, held) and
                 gold documents with no prediction stay in the denominator; nothing is dropped.
    accepted F1  per-class tp/fp/fn over accepted documents only, multi-label sets; macro = mean of class
                 F1, micro = pooled counts. This is the "macro F1 on accepted labels" of U31.
    end-to-end   the same, with every abstained document's gold labels counted as missed (fn).
    critical     an accepted document whose proposed labels share nothing with its gold labels (or the
                 caller's own predicate): a wrong group, which U31 does not allow at any coverage.
*/

export const GOLD_SET_REQUIREMENTS = {
  documents: 500,
  macroF1AcceptedMin: 0.9,
  coverageMin: 0.85,
  criticalWrongMax: 0,
  needs: [
    "500 stratified human-labelled documents (gold labels by people, not by this classifier or any model)",
    "rights-cleared sources (written permission to copy and label each document)",
    "labeller instructions (label definitions, multi-label and unknown rules, adjudication procedure)",
    "U31 strata definition (language and domain strata with the minimum documents per stratum)",
  ],
} as const;

export type EvalDoc = Readonly<{ id: string; language: string; domain: string; gold: readonly string[] }>;
export type EvalPrediction = Readonly<{ id: string; status: "accepted" | "uncertain" | "unknown" | "held"; labels: readonly string[] }>;
export type EvalOptions = Readonly<{
  minStratumDocs?: number;
  /** Which accepted, wrong documents are critical. Default: no overlap between gold and proposed labels. */
  isCritical?: (gold: readonly string[], predicted: readonly string[]) => boolean;
}>;

type Row = Readonly<{ id: string; language: string; domain: string; gold: readonly string[]; status: EvalPrediction["status"]; labels: readonly string[]; missing: boolean }>;
type Counts = { tp: number; fp: number; fn: number };

const ratio = (num: number, den: number) => (den === 0 ? null : num / den);
const f1Of = ({ tp, fp, fn }: Counts) => (2 * tp + fp + fn === 0 ? null : (2 * tp) / (2 * tp + fp + fn));
const mean = (values: readonly (number | null)[]) => {
  const present = values.filter((v): v is number => v !== null);
  return present.length === 0 ? null : present.reduce((a, b) => a + b, 0) / present.length;
};

function tally(rows: readonly Row[], abstentionsMissGold: boolean): Map<string, Counts> {
  const classes = new Map<string, Counts>();
  const at = (label: string) => {
    let counts = classes.get(label);
    if (!counts) classes.set(label, counts = { tp: 0, fp: 0, fn: 0 });
    return counts;
  };
  for (const row of rows) {
    const gold = new Set(row.gold);
    if (row.status !== "accepted") {
      if (abstentionsMissGold) for (const label of gold) at(label).fn += 1;
      continue;
    }
    const predicted = new Set(row.labels);
    for (const label of new Set([...gold, ...predicted])) {
      if (gold.has(label) && predicted.has(label)) at(label).tp += 1;
      else if (predicted.has(label)) at(label).fp += 1;
      else at(label).fn += 1;
    }
  }
  return classes;
}

const summarize = (classes: Map<string, Counts>) => ({
  macroF1: mean([...classes.values()].map(f1Of)),
  microF1: f1Of([...classes.values()].reduce((sum, c) => ({ tp: sum.tp + c.tp, fp: sum.fp + c.fp, fn: sum.fn + c.fn }), { tp: 0, fp: 0, fn: 0 })),
});

const defaultCritical = (gold: readonly string[], predicted: readonly string[]) => !predicted.some((label) => gold.includes(label));

/** The numbers the bootstrap resamples; evaluateClassification adds the strata and the lists on top. */
function core(rows: readonly Row[], isCritical: NonNullable<EvalOptions["isCritical"]> = defaultCritical) {
  const acceptedRows = rows.filter((row) => row.status === "accepted");
  const classes = tally(rows, false);
  return {
    total: rows.length, acceptedCount: acceptedRows.length, coverage: ratio(acceptedRows.length, rows.length),
    classes, ...summarize(classes),
    criticalIds: acceptedRows.filter((row) => isCritical(row.gold, row.labels)).map((row) => row.id),
  };
}

function join(docs: readonly EvalDoc[], preds: readonly EvalPrediction[]) {
  const byId = new Map<string, EvalPrediction>();
  const duplicatePredictionIds: string[] = [];
  for (const pred of preds) {
    if (byId.has(pred.id)) duplicatePredictionIds.push(pred.id);
    else byId.set(pred.id, pred);
  }
  const goldIds = new Set(docs.map((doc) => doc.id));
  const rows: Row[] = docs.map((doc) => {
    const pred = byId.get(doc.id);
    return { id: doc.id, language: doc.language, domain: doc.domain, gold: doc.gold,
      status: pred?.status ?? "held", labels: pred?.status === "accepted" ? pred.labels : [], missing: pred === undefined };
  });
  return { rows, duplicatePredictionIds, extraPredictionIds: [...byId.keys()].filter((id) => !goldIds.has(id)),
    missingPredictionIds: rows.filter((row) => row.missing).map((row) => row.id) };
}

export function evaluateClassification(docs: readonly EvalDoc[], preds: readonly EvalPrediction[], options: EvalOptions = {}) {
  const minStratumDocs = options.minStratumDocs ?? 30;
  const { rows, duplicatePredictionIds, extraPredictionIds, missingPredictionIds } = join(docs, preds);
  const main = core(rows, options.isCritical);
  const perClass = Object.fromEntries([...main.classes].sort(([a], [b]) => a.localeCompare(b)).map(([label, c]) =>
    [label, { ...c, precision: ratio(c.tp, c.tp + c.fp), recall: ratio(c.tp, c.tp + c.fn), f1: f1Of(c) }]));
  const endToEnd = summarize(tally(rows, true));

  const strataFor = (dimension: "language" | "domain") => {
    const groups = new Map<string, Row[]>();
    for (const row of rows) groups.set(row[dimension], [...(groups.get(row[dimension]) ?? []), row]);
    return Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, members]) => {
      const stats = core(members, options.isCritical);
      return [name, { total: stats.total, accepted: stats.acceptedCount, coverage: stats.coverage, microF1: stats.microF1,
        underpowered: stats.total < minStratumDocs }];
    }));
  };
  const strata = { language: strataFor("language"), domain: strataFor("domain") };
  const worstOf = (group: Record<string, { coverage: number | null; microF1: number | null }>) => {
    const pick = (key: "coverage" | "microF1") => {
      const entries = Object.entries(group).filter(([, s]) => s[key] !== null).map(([stratum, s]) => ({ stratum, value: s[key] as number }));
      return entries.sort((a, b) => a.value - b.value || a.stratum.localeCompare(b.stratum))[0] ?? null;
    };
    return { coverage: pick("coverage"), microF1: pick("microF1"),
      withoutAcceptedF1: Object.entries(group).filter(([, s]) => s.microF1 === null).map(([stratum]) => stratum) };
  };

  return {
    total: main.total, acceptedCount: main.acceptedCount, coverage: main.coverage,
    abstained: {
      uncertain: rows.filter((r) => r.status === "uncertain").length, unknown: rows.filter((r) => r.status === "unknown").length,
      held: rows.filter((r) => r.status === "held" && !r.missing).length, missing: missingPredictionIds.length,
    },
    accepted: { macroF1: main.macroF1, microF1: main.microF1, perClass },
    endToEnd,
    criticalWrong: { count: main.criticalIds.length, documentIds: main.criticalIds },
    strata, worst: { language: worstOf(strata.language), domain: worstOf(strata.domain) },
    missingPredictionIds, extraPredictionIds, duplicatePredictionIds,
  };
}
export type EvalReport = ReturnType<typeof evaluateClassification>;

/* ---------------------------------------- duplicate pairs ---------------------------------------- */

const pairKey = ([a, b]: readonly [string, string]) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/** Precision/recall of unordered document pairs. A zero denominator is null, never 1 and never NaN. */
export function evaluatePairs(gold: readonly (readonly [string, string])[], predicted: readonly (readonly [string, string])[]) {
  const keys = (pairs: readonly (readonly [string, string])[]) => new Set(pairs.filter(([a, b]) => a !== b).map(pairKey));
  const g = keys(gold);
  const p = keys(predicted);
  const tp = [...p].filter((key) => g.has(key)).length;
  const counts = { tp, fp: p.size - tp, fn: g.size - tp };
  return { tp, predicted: p.size, gold: g.size, precision: ratio(tp, p.size), recall: ratio(tp, g.size), f1: f1Of(counts) };
}

/* ------------------------------------------- bootstrap ------------------------------------------- */

/** mulberry32: a small seeded generator; the same seed gives the same intervals on every machine. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type BootstrapOptions = Readonly<{ iterations?: number; alpha?: number; seed?: number; rng?: () => number }>;
export type Interval = Readonly<{ low: number | null; high: number | null; iterations: number; usable: number }>;

/**
 * Percentile bootstrap over n documents. `statistic` receives the resampled document indices; a resample on which it is
 * undefined (null) is counted in `iterations` but not in `usable`, so the caller sees how many resamples had no answer.
 */
export function bootstrapInterval(n: number, statistic: (indices: readonly number[]) => number | null, options: BootstrapOptions = {}): Interval {
  const iterations = options.iterations ?? 1000;
  const alpha = options.alpha ?? 0.05;
  const rng = options.rng ?? seededRandom(options.seed ?? 1);
  const values: number[] = [];
  for (let at = 0; at < iterations; at += 1) {
    const value = statistic(Array.from({ length: n }, () => Math.floor(rng() * n)));
    if (value !== null) values.push(value);
  }
  if (values.length === 0) return { low: null, high: null, iterations, usable: 0 };
  values.sort((a, b) => a - b);
  const m = values.length;
  const low = Math.min(m - 1, Math.max(0, Math.floor((alpha / 2) * m + 1e-9)));
  const high = Math.min(m - 1, Math.max(0, Math.ceil((1 - alpha / 2) * m - 1e-9) - 1));
  return { low: values[low]!, high: values[high]!, iterations, usable: m };
}

export type BootstrapMetric = "coverage" | "acceptedMacroF1" | "acceptedMicroF1";

/** Resamples documents as (gold, prediction) pairs, so a document keeps its own prediction in every resample. */
export function bootstrapMetricCI(docs: readonly EvalDoc[], preds: readonly EvalPrediction[], metric: BootstrapMetric,
  options: BootstrapOptions & Pick<EvalOptions, "isCritical"> = {}): Interval {
  const { rows } = join(docs, preds);
  const pick = (stats: ReturnType<typeof core>) => (metric === "coverage" ? stats.coverage : metric === "acceptedMacroF1" ? stats.macroF1 : stats.microF1);
  return bootstrapInterval(rows.length, (indices) => pick(core(indices.map((i) => rows[i]!), options.isCritical)), options);
}

/* --------------------------------------- the acceptance gate --------------------------------------- */

export type GoldMeta = Readonly<{
  provenance: "human_gold" | "synthetic";
  rightsCleared: boolean;
  labellerInstructionsRef: string | null;
  requiredStrata: Readonly<{ language: readonly string[]; domain: readonly string[] }>;
}>;

/**
 * BLOCKED while any precondition of a real gold set is missing (reasons say which); only then FAIL or PASS on the
 * U31 thresholds. A synthetic corpus is BLOCKED whatever its numbers. PASS here is "the harness criteria hold on
 * this gold set", not a repository acceptance: U50 stays open until an independent review accepts the evidence.
 */
export function judgeAcceptance(report: EvalReport, meta: GoldMeta): { verdict: "BLOCKED" | "FAIL" | "PASS"; reasons: string[] } {
  const blocked: string[] = [];
  if (meta.provenance !== "human_gold") blocked.push("gold_not_human_labelled");
  if (report.total < GOLD_SET_REQUIREMENTS.documents) blocked.push("gold_set_below_500_documents");
  if (!meta.rightsCleared) blocked.push("sources_not_rights_cleared");
  if (!meta.labellerInstructionsRef) blocked.push("labeller_instructions_missing");
  if (meta.requiredStrata.language.length === 0 && meta.requiredStrata.domain.length === 0) blocked.push("u31_strata_undefined");
  for (const dimension of ["language", "domain"] as const) {
    for (const name of meta.requiredStrata[dimension]) {
      if (!report.strata[dimension][name] || report.strata[dimension][name]!.total === 0) blocked.push(`required_stratum_empty:${dimension}:${name}`);
    }
  }
  if (blocked.length > 0) return { verdict: "BLOCKED", reasons: blocked };
  const failed: string[] = [];
  if (report.accepted.macroF1 === null || report.accepted.macroF1 < GOLD_SET_REQUIREMENTS.macroF1AcceptedMin) failed.push("macro_f1_below_target");
  if (report.coverage === null || report.coverage < GOLD_SET_REQUIREMENTS.coverageMin) failed.push("coverage_below_target");
  if (report.criticalWrong.count > GOLD_SET_REQUIREMENTS.criticalWrongMax) failed.push("critical_wrong_type_present");
  return { verdict: failed.length === 0 ? "PASS" : "FAIL", reasons: failed };
}

/** The harness input for one classified document: accepted labels only when accepted; every other status abstains. */
export const predictionFromClassification = (c: { documentKey: string; status: EvalPrediction["status"]; acceptedLabels: readonly string[] }): EvalPrediction =>
  ({ id: c.documentKey, status: c.status, labels: c.status === "accepted" ? c.acceptedLabels : [] });
