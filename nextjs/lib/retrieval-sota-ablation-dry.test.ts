import { writeFileSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { runRetrievalPipeline } from "./retrieval-pipeline";
import {
  createAblationHarness, unit, type AblationScenario, type SearchRule, type StoredUnit,
} from "./__fixtures__/sota-wiring/ablation-harness";
import { COLLECTION, MANIFEST, PROFILE, WORKSPACE, WORLD_STATE } from "./__fixtures__/sota-wiring/pipeline-harness";

/*
  SOTA ablation dry run (offline simulation, no network, no model calls).

  Question: the live 20-query route diff (2026-12-18) enabled only O1 = { bm25, exact } and found
  19/20 top-10 contexts byte-identical to OFF (the remaining query only swapped two positions).
  Does enabling all four SOTA flags -- { bm25, exact, dates, multihop } -- change the top-10 ranking
  versus OFF on multi-hop and temporal queries?

  This test runs the REAL runRetrievalPipeline through 20 synthetic multi-hop/temporal queries against
  a deterministic offline world. Only the network boundary (PostgREST `fetch`) and the embedder/reranker
  adapters are stubs (see ablation-harness.ts); every ranking stage, RRF, post-rerank RRF, World Gate,
  and ContextPacket is the production code. MMR is pinned OFF (`mmr: false`) because it is not one of
  the four flags under test and auto-enables at this HEAD whenever any SOTA signal fires (the live
  preview commit 44ac53f3 had no MMR).

  Arms:
    OFF   no `sota` input
    O1    { bm25: true, exact: true, mmr: false }             (the live canary arm)
    ALL4  { bm25: true, exact: true, dates: { anchorDate }, multihop: true, mmr: false }

  Set SOTA_ABLATION_REPORT_JSON=<path> to write the full per-query diff metrics JSON artifact.

  This is a synthetic mechanism check, NOT a benchmark accuracy claim: it proves the stages compose and
  that multihop/date signals can move top-10 evidence, not that any real corpus improves.
*/

const harness = createAblationHarness();
afterEach(() => harness.undo());
afterAll(() => harness.undo());

type Category = "multihop-decompose" | "multihop-bridge" | "multihop-graph" | "temporal-range" | "temporal-intent";

type SimQuery = AblationScenario & {
  id: string;
  category: Category;
  question: string;
  anchorDate: string;
};

/** Deterministic, readable unit id: 2 hex digits for the query + 4 hex chars for the role, padded to 32 hex. */
function uid(queryNumber: number, role: string): string {
  return `retrieval-unit-${(queryNumber.toString(16).padStart(2, "0") + role.padStart(4, "0")).padEnd(32, "0")}`;
}

const roles = {
  strong: (n: number) => `d0${n}`,
  weakA: "e01",
  weakB: "e02",
  fillerA: "f01",
  fillerB: "f02",
  target: "a01",
  targetB: "a02",
  near: "b01",
  far: "b02",
} as const;

/** Appends a unit-unique non-query token so MMR never treats sibling distractors as near-duplicates. */
function withUnique(text: string, tag: string): string {
  return `${text} ${tag}`;
}

function strongUnits(q: number, text: string, count = 8, claimAt?: { index: number; claim: string }): StoredUnit[] {
  return Array.from({ length: count }, (_, index) => unit({
    unit_id: uid(q, roles.strong(index + 1)),
    text: withUnique(text, `zq${q}d${index + 1}`),
    ...(claimAt && index === claimAt.index ? { claim_ids: [claimAt.claim] } : {}),
  }));
}

function fillerUnits(q: number): StoredUnit[] {
  const text = "padding for unrelated filler content and general administrative notes.";
  return [
    unit({ unit_id: uid(q, roles.fillerA), text: withUnique(text, `zq${q}f1`) }),
    unit({ unit_id: uid(q, roles.fillerB), text: withUnique(text, `zq${q}f2`) }),
  ];
}

function temporalQuery(
  q: number,
  id: string,
  category: "temporal-range" | "temporal-intent",
  question: string,
  anchorDate: string,
  strongText: string,
  weakText: string | [string, string],
  targetText: string,
  options: { denseOrderSwap?: boolean; hopRules?: SearchRule[] } = {},
): SimQuery {
  const strongIds = Array.from({ length: 8 }, (_, index) => uid(q, roles.strong(index + 1)));
  const weakIds = [uid(q, roles.weakA), uid(q, roles.weakB)];
  const targetId = uid(q, roles.target);
  const lexicalIds = [...strongIds, ...weakIds, targetId];
  const denseIds = options.denseOrderSwap
    ? [...strongIds, weakIds[1]!, weakIds[0]!, targetId]
    : lexicalIds;
  const weakTexts: [string, string] = typeof weakText === "string" ? [weakText, weakText] : weakText;
  return {
    id, category, question, anchorDate,
    units: [
      ...strongUnits(q, strongText),
      unit({ unit_id: weakIds[0]!, text: withUnique(weakTexts[0], `zq${q}w1`) }),
      unit({ unit_id: weakIds[1]!, text: withUnique(weakTexts[1], `zq${q}w2`) }),
      unit({ unit_id: targetId, text: targetText }),
    ],
    lexicalIds, denseIds,
    lexicalRules: options.hopRules ?? [], denseRules: options.hopRules ?? [],
  };
}

function multihopBase(
  q: number,
  id: string,
  category: Category,
  question: string,
  strongText: string,
  extraUnits: StoredUnit[],
  lexicalRules: SearchRule[],
  denseRules: SearchRule[],
): SimQuery {
  const strongIds = Array.from({ length: 8 }, (_, index) => uid(q, roles.strong(index + 1)));
  const fillers = fillerUnits(q);
  const fillerIds = [uid(q, roles.fillerA), uid(q, roles.fillerB)];
  return {
    id, category, question, anchorDate: "2023-05-18",
    units: [...strongUnits(q, strongText), ...fillers, ...extraUnits],
    lexicalIds: [...strongIds, ...fillerIds],
    denseIds: [...strongIds, ...fillerIds],
    lexicalRules, denseRules,
  };
}

function decomposeQuery(q: number, id: string, question: string, brandA: string, brandB: string, metric: string): SimQuery {
  const strongText = `${question.toLowerCase()}.`;
  const targetA = uid(q, roles.target);
  const targetB = uid(q, roles.targetB);
  const lowerA = brandA.toLowerCase();
  const lowerB = brandB.toLowerCase();
  return multihopBase(
    q, id, "multihop-decompose", question, strongText,
    [
      unit({ unit_id: targetA, text: `${brandA} reported ${metric} of eleven percent.` }),
      unit({ unit_id: targetB, text: `${brandB} reported ${metric} of seven percent.` }),
    ],
    [
      { all: [lowerA], none: [lowerB], ids: [targetA] },
      { all: [lowerB], none: [lowerA], ids: [targetB] },
    ],
    [
      { all: [lowerA], none: [lowerB], ids: [targetA] },
      { all: [lowerB], none: [lowerA], ids: [targetB] },
    ],
  );
}

function bridgeQuery(
  q: number, id: string, question: string,
  commonStrong: string, bridgeWord: string, hopTargetText: string,
): SimQuery {
  const strongIds = Array.from({ length: 8 }, (_, index) => uid(q, roles.strong(index + 1)));
  const target = uid(q, roles.target);
  const fillers = fillerUnits(q);
  const fillerIds = [uid(q, roles.fillerA), uid(q, roles.fillerB)];
  const bridgeToken = bridgeWord.toLowerCase();
  // d03 swaps the template's last token for the capitalised first-hop bridge entity: same token count and
  // the same question-term multiset as every other strong distractor, so BM25/exact/reranker tie identically.
  const hop1Strong = commonStrong.replace(/bridgeword$/, bridgeWord);
  const units = [
    ...strongIds.map((unitId, index) => unit({
      unit_id: unitId,
      text: withUnique(index === 2 ? hop1Strong : commonStrong, `zq${q}d${index + 1}`),
    })),
    ...fillers,
    unit({ unit_id: target, text: hopTargetText }),
  ];
  const rule: SearchRule = { all: [bridgeToken], ids: [target] };
  return {
    id, category: "multihop-bridge", question, anchorDate: "2023-05-18",
    units,
    lexicalIds: [...strongIds, ...fillerIds],
    denseIds: [...strongIds, ...fillerIds],
    lexicalRules: [rule],
    denseRules: [{ ...rule }],
  };
}

function graphQuery(q: number, id: string, question: string, nearText: string, farText: string): SimQuery {
  const strongIds = Array.from({ length: 8 }, (_, index) => uid(q, roles.strong(index + 1)));
  const near = uid(q, roles.near);
  const far = uid(q, roles.far);
  const claim = `claim-graph-${q}`;
  const entity = `entity-graph-${q}`;
  const strongText = `report ${question.toLowerCase().replace(/\?$/, "")} summary.`;
  const units = [
    // d05 is the seed: it carries the claim that reaches the depth-1 neighbour (near).
    ...strongUnits(q, strongText, 8, { index: 4, claim }),
    ...fillerUnits(q),
    unit({ unit_id: near, text: nearText, claim_ids: [claim], entity_ids: [entity] }),
    unit({ unit_id: far, text: farText, entity_ids: [entity] }),
  ];
  return {
    id, category: "multihop-graph", question, anchorDate: "2023-05-18",
    units,
    lexicalIds: [...strongIds, uid(q, roles.fillerA), uid(q, roles.fillerB)],
    denseIds: [...strongIds, uid(q, roles.fillerA), uid(q, roles.fillerB)],
    // bridgeHop also runs under multihop:true: the hop query carries the named term "oslo" from the far
    // unit, and a real AND-style lexical search returns only the unit that holds it.
    lexicalRules: [{ all: ["oslo"], ids: [far] }],
    denseRules: [{ all: ["oslo"], ids: [far] }],
  };
}

// ---- The 20 simulated queries: 10 multi-hop + 10 temporal --------------------------------

const QUERIES: SimQuery[] = [
  // temporal range (6): explicit relative/absolute date resolved against anchorDate
  temporalQuery(1, "sim_t_range_1", "temporal-range", "What did Melanie do yesterday?", "2023-05-18",
    "what did Melanie do yesterday what did Melanie do yesterday.", "Melanie visited the park yesterday.",
    "Melanie visited the clinic on 2023-05-17."),
  temporalQuery(2, "sim_t_range_2", "temporal-range", "Where did Jonas go last Monday?", "2023-05-18",
    "where did Jonas go last Monday where did Jonas go last Monday.", "Jonas rested on Monday.",
    "Jonas traveled to Oslo on 2023-05-15.",
    { hopRules: [{ all: ["oslo"], ids: [uid(2, roles.target)] }] }),
  temporalQuery(3, "sim_t_range_3", "temporal-range", "What happened two days ago?", "2023-06-10",
    "what happened two days ago what happened two days ago.", "Nothing happened long ago.",
    "A shipment happened on 2023-06-08."),
  temporalQuery(4, "sim_t_range_4", "temporal-range", "What did Gina buy last week?", "2023-05-18",
    "what did Gina buy last week what did Gina buy last week.", "Gina rested last time.",
    "Gina purchased a bicycle on 2023-05-11."),
  temporalQuery(5, "sim_t_range_5", "temporal-range", "Where was the meeting last Tuesday?", "2023-05-18",
    "where was the meeting last Tuesday where was the meeting last Tuesday.", "Meeting happened last Friday.",
    "The meeting took place in Berlin on 2023-05-16.",
    { hopRules: [{ all: ["berlin"], ids: [uid(5, roles.target)] }] }),
  temporalQuery(6, "sim_t_range_6", "temporal-range", "What did Caroline do the day before yesterday?", "2023-05-18",
    "what did Caroline do the day before yesterday what did Caroline do the day before yesterday.",
    "Caroline visited before noon.",
    "Caroline signed the supplier agreement on 2023-05-16."),

  // temporal intent (4): "When did...", "What date...", "happened first", "how many days ago"
  temporalQuery(7, "sim_t_intent_1", "temporal-intent", "When did Melanie go to the clinic?", "2023-05-18",
    "when did Melanie go to the clinic when did Melanie go to the clinic.",
    "Melanie did go to the clinic regularly.",
    "Melanie visited the clinic on 2023-05-07."),
  temporalQuery(8, "sim_t_intent_2", "temporal-intent", "What date did Jonas sign the lease?", "2023-05-18",
    "what date did Jonas sign the lease what date did Jonas sign the lease.",
    "Jonas will sign the date today.",
    "Jonas signed the lease on 2023-04-02."),
  temporalQuery(9, "sim_t_intent_3", "temporal-intent", "Which happened first: the audit or the merger?", "2023-05-18",
    "which happened first the audit or the merger happened first which happened first.",
    "The audit happened first before the merger.",
    "The audit report was filed on 2023-03-14."),
  // One simulated O1 reorder (non-identical order, identical item set) mirrors the live route diff's
  // single locomo_c00_q003 position swap: weak e01/e02 tie on lexical+dense+reranker, shorter e02 wins BM25.
  temporalQuery(10, "sim_t_intent_4", "temporal-intent", "How many days ago did Gina launch her store?", "2023-05-18",
    "how many days ago did Gina launch her store how many days ago did Gina launch her store.",
    ["Gina did launch her store many days ago today.", "Gina did launch her store many days ago."],
    "Gina launched her store on 2023-05-01.",
    { denseOrderSwap: true }),

  // multi-hop decompose (3): comparison questions split into per-entity sub-questions
  decomposeQuery(11, "sim_mh_decompose_1", "Compare Northwind and Contoso revenue growth", "Northwind", "Contoso", "revenue growth"),
  decomposeQuery(12, "sim_mh_decompose_2", "Compare Apple and Microsoft profit margins", "Apple", "Microsoft", "profit margins"),
  decomposeQuery(13, "sim_mh_decompose_3", "Compare Tesla and Rivian delivery numbers", "Tesla", "Rivian", "delivery numbers"),

  // multi-hop bridgeHop (4): first-hop evidence names an entity absent from the question
  bridgeQuery(14, "sim_mh_bridge_1",
    "Which city did the founder of Project Halcyon move to?",
    "project halcyon founder did move to the city office bridgeword",
    "Mira", "mira relocated to lisbon in 2022."),
  bridgeQuery(15, "sim_mh_bridge_2",
    "Who manufactures the Widget used by Orion Labs?",
    "orion labs said who manufactures the widget used by teams bridgeword",
    "Acme", "acme was founded by jane roe in 1970."),
  bridgeQuery(16, "sim_mh_bridge_3",
    "Which company acquired the maker of the Nova sensor?",
    "report company acquired the maker of the nova sensor bridgeword",
    "Helix", "helix was acquired by brava group in 2019."),
  bridgeQuery(17, "sim_mh_bridge_4",
    "Where is the headquarters of the supplier that builds the Kestrel engine?",
    "report is headquarters of supplier that builds kestrel engine bridgeword",
    "Meridian", "meridian has its headquarters in zurich."),

  // multi-hop graphDepth2 (3): seed d05 -claim- near -entity- far
  graphQuery(18, "sim_mh_graph_1", "Tell me about the Alder initiative",
    "The Alder initiative team shares the programme.", "About the Alder initiative they told Oslo."),
  graphQuery(19, "sim_mh_graph_2", "Tell me about the Cedar project",
    "The Cedar project team shares the programme.", "About the Cedar project they told Oslo."),
  graphQuery(20, "sim_mh_graph_3", "Tell me about the Maple programme",
    "The Maple programme team shares the research.", "About the Maple programme they told Oslo."),
];

type ArmName = "OFF" | "O1" | "ALL4";

type ArmResult = {
  ok: boolean;
  code: string | null;
  ids: string[];
  texts: string[];
  ctxChars: number;
  sota: Record<string, unknown> | null;
  degradations: string[];
};

async function runArm(query: SimQuery, arm: ArmName): Promise<ArmResult> {
  harness.setScenario(query);
  // MMR is not one of the four flags under test and auto-enables whenever any SOTA signal fires; it is
  // pinned off so the diff measures the 4-flag arm alone (the live preview commit 44ac53f3 had no MMR).
  const sota = arm === "O1"
    ? { bm25: true, exact: true, mmr: false }
    : arm === "ALL4"
      ? { bm25: true, exact: true, dates: { anchorDate: query.anchorDate }, multihop: true, mmr: false }
      : undefined;
  const result = await runRetrievalPipeline({
    workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: MANIFEST, worldStateId: WORLD_STATE,
    question: query.question, profile: PROFILE, embedder: harness.embedder, reranker: harness.reranker,
    contextLimit: 10,
    ...(sota ? { sota } : {}),
  } as never);
  if (!result.ok) return { ok: false, code: result.code, ids: [], texts: [], ctxChars: 0, sota: null, degradations: [] };
  const items = result.packet.items.slice(0, 10);
  return {
    ok: true, code: null,
    ids: items.map((item) => item.unitId),
    texts: items.map((item) => item.text),
    ctxChars: items.reduce((sum, item) => sum + item.text.length, 0),
    sota: (result.diagnostics.sota ?? null) as unknown as Record<string, unknown> | null,
    degradations: result.diagnostics.degradations,
  };
}

type DiffMetrics = {
  id: string;
  category: Category;
  status: "ok" | "error";
  off_count: number;
  on_count: number;
  off_ids: string[];
  on_ids: string[];
  off_ctx_chars: number;
  on_ctx_chars: number;
  same_item_ids: boolean;
  same_order: boolean;
  same_texts: boolean;
  off_only: string[];
  on_only: string[];
  positions_changed: number;
  /** |intersection| / |union| over top-10 unit-id sets. */
  jaccard: number;
  /** Sum of |off_position - on_position| over shared ids (0-based positions); absent = no contribution. */
  rank_displacement: number;
  /** Mean absolute position shift over shared ids. */
  mean_shared_displacement: number;
  changed: boolean;
  diagnostics: Record<string, unknown> | null;
};

function diffMetrics(query: SimQuery, off: ArmResult, on: ArmResult): DiffMetrics {
  const offIds = off.ids;
  const onIds = on.ids;
  const offSet = new Set(offIds);
  const onSet = new Set(onIds);
  const shared = offIds.filter((id) => onSet.has(id));
  const union = new Set([...offIds, ...onIds]);
  const intersection = offIds.filter((id) => onSet.has(id));
  let displacement = 0;
  for (const id of shared) displacement += Math.abs(offIds.indexOf(id) - onIds.indexOf(id));
  return {
    id: query.id,
    category: query.category,
    status: off.ok && on.ok ? "ok" : "error",
    off_count: offIds.length,
    on_count: onIds.length,
    off_ids: offIds,
    on_ids: onIds,
    off_ctx_chars: off.ctxChars,
    on_ctx_chars: on.ctxChars,
    same_item_ids: offSet.size === onSet.size && [...offSet].every((id) => onSet.has(id)),
    same_order: offIds.length === onIds.length && offIds.every((id, index) => onIds[index] === id),
    same_texts: JSON.stringify(off.ids.map((id, index) => [id, off.texts[index]])) === JSON.stringify(on.ids.map((id, index) => [id, on.texts[index]])),
    off_only: [...offSet].filter((id) => !onSet.has(id)).sort(),
    on_only: [...onSet].filter((id) => !offSet.has(id)).sort(),
    positions_changed: Math.max(offIds.length, onIds.length) === 0
      ? 0
      : Array.from({ length: Math.max(offIds.length, onIds.length) }, (_, index) => index).filter((index) => offIds[index] !== onIds[index]).length,
    jaccard: union.size === 0 ? 1 : intersection.length / union.size,
    rank_displacement: displacement,
    mean_shared_displacement: shared.length === 0 ? 0 : displacement / shared.length,
    changed: !(offIds.length === onIds.length && offIds.every((id, index) => onIds[index] === id)),
    diagnostics: on.sota,
  };
}

type ArmSummary = {
  arm: ArmName;
  queries: number;
  ok: number;
  identical_context: number;
  identical_context_rate: number;
  same_item_ids: number;
  same_item_ids_rate: number;
  same_order: number;
  same_order_rate: number;
  changed: number;
  changed_rate: number;
  mean_positions_changed: number;
  mean_jaccard: number;
  mean_rank_displacement: number;
  mean_shared_displacement: number;
  total_off_only_units: number;
  total_on_only_units: number;
  channel_fired: Record<string, number>;
  per_category: Record<string, { queries: number; identical_context: number; changed: number; mean_jaccard: number }>;
};

function summarize(arm: ArmName, rows: DiffMetrics[]): ArmSummary {
  const n = rows.length;
  const fired: Record<string, number> = {
    bm25: 0, exact: 0, date: 0, subQuestions: 0, bridgeHop: 0, structure2: 0, mmrDeferred: 0,
  };
  const byCategory: Record<string, DiffMetrics[]> = {};
  for (const row of rows) {
    (byCategory[row.category] ??= []).push(row);
    const diag = row.diagnostics ?? {};
    if (Number(diag.bm25Count ?? 0) > 0) fired.bm25! += 1;
    if (Number(diag.exactCount ?? 0) > 0) fired.exact! += 1;
    if (Number(diag.dateCount ?? 0) > 0) fired.date! += 1;
    if (Number(diag.subQuestionCount ?? 0) > 0) fired.subQuestions! += 1;
    if (Number(diag.bridgeRounds ?? 0) > 0) fired.bridgeHop! += 1;
    if (Number(diag.structure2Count ?? 0) > 0) fired.structure2! += 1;
    if (Number(diag.mmrDeferredCount ?? 0) > 0) fired.mmrDeferred! += 1;
  }
  const perCategory: ArmSummary["per_category"] = {};
  for (const [category, list] of Object.entries(byCategory)) {
    perCategory[category] = {
      queries: list.length,
      identical_context: list.filter((row) => row.same_texts).length,
      changed: list.filter((row) => row.changed).length,
      mean_jaccard: list.reduce((sum, row) => sum + row.jaccard, 0) / list.length,
    };
  }
  const mean = (pick: (row: DiffMetrics) => number) => n === 0 ? 0 : rows.reduce((sum, row) => sum + pick(row), 0) / n;
  const identical = rows.filter((row) => row.same_texts).length;
  const sameIds = rows.filter((row) => row.same_item_ids).length;
  const sameOrd = rows.filter((row) => row.same_order).length;
  return {
    arm, queries: n,
    ok: rows.filter((row) => row.status === "ok").length,
    identical_context: identical,
    identical_context_rate: n === 0 ? 0 : identical / n,
    same_item_ids: sameIds,
    same_item_ids_rate: n === 0 ? 0 : sameIds / n,
    same_order: sameOrd,
    same_order_rate: n === 0 ? 0 : sameOrd / n,
    changed: n - sameOrd,
    changed_rate: n === 0 ? 0 : (n - sameOrd) / n,
    mean_positions_changed: mean((row) => row.positions_changed),
    mean_jaccard: mean((row) => row.jaccard),
    mean_rank_displacement: mean((row) => row.rank_displacement),
    mean_shared_displacement: mean((row) => row.mean_shared_displacement),
    total_off_only_units: rows.reduce((sum, row) => sum + row.off_only.length, 0),
    total_on_only_units: rows.reduce((sum, row) => sum + row.on_only.length, 0),
    channel_fired: fired,
    per_category: perCategory,
  };
}

describe("SOTA ablation dry run: all-4 flags vs OFF on multi-hop/temporal queries", () => {
  const rowsByArm: Record<"O1" | "ALL4", DiffMetrics[]> = { O1: [], ALL4: [] };

  it("runs all 20 queries offline through OFF, O1 and ALL4 and computes diff metrics", async () => {
    for (const query of QUERIES) {
      const off = await runArm(query, "OFF");
      expect(off.ok, `${query.id} OFF failed: ${off.code}`).toBe(true);
      const o1 = await runArm(query, "O1");
      expect(o1.ok, `${query.id} O1 failed: ${o1.code}`).toBe(true);
      const all4 = await runArm(query, "ALL4");
      expect(all4.ok, `${query.id} ALL4 failed: ${all4.code}`).toBe(true);
      rowsByArm.O1.push(diffMetrics(query, off, o1));
      rowsByArm.ALL4.push(diffMetrics(query, off, all4));
    }
    expect(rowsByArm.O1.every((row) => row.status === "ok")).toBe(true);
    expect(rowsByArm.ALL4.every((row) => row.status === "ok")).toBe(true);
  });

  it("reproduces the O1 issue: bm25+exact alone leaves 19/20 top-10 contexts identical", () => {
    const summary = summarize("O1", rowsByArm.O1);
    expect(summary.identical_context).toBe(19);
    expect(summary.identical_context_rate).toBe(0.95);
    expect(summary.same_item_ids).toBe(20);
    expect(summary.changed).toBe(1);
    expect(summary.mean_positions_changed).toBe(0.1);
    expect(summary.mean_jaccard).toBe(1);
    expect(summary.total_off_only_units).toBe(0);
    expect(summary.total_on_only_units).toBe(0);
    expect(summary.channel_fired).toEqual({ bm25: 20, exact: 5, date: 0, subQuestions: 0, bridgeHop: 0, structure2: 0, mmrDeferred: 0 });
    const moved = rowsByArm.O1.filter((row) => !row.same_order);
    expect(moved).toHaveLength(1);
    expect(moved[0]!.id).toBe("sim_t_intent_4");
    expect(moved[0]!.positions_changed).toBe(2);
    expect(moved[0]!.off_only).toEqual([]);
    expect(moved[0]!.on_only).toEqual([]);
  });

  it("pins the ALL4 aggregate metrics for the combined retrieval configuration", () => {
    const summary = summarize("ALL4", rowsByArm.ALL4);
    expect(summary.identical_context).toBe(2);
    expect(summary.identical_context_rate).toBe(0.1);
    expect(summary.changed).toBe(18);
    expect(summary.changed_rate).toBe(0.9);
    expect(summary.same_item_ids).toBe(2);
    expect(summary.mean_positions_changed).toBe(5.35);
    expect(summary.mean_jaccard).toBeCloseTo(0.8136363636363635, 12);
    expect(summary.mean_rank_displacement).toBe(14.35);
    expect(summary.mean_shared_displacement).toBeCloseTo(1.594444444444444, 12);
    expect(summary.total_off_only_units).toBe(21);
    expect(summary.total_on_only_units).toBe(21);
    expect(summary.channel_fired).toEqual({ bm25: 20, exact: 5, date: 10, subQuestions: 3, bridgeHop: 9, structure2: 11, mmrDeferred: 0 });
    expect(summary.per_category).toEqual({
      "temporal-range": { queries: 6, identical_context: 0, changed: 6, mean_jaccard: 9 / 11 },
      "temporal-intent": { queries: 4, identical_context: 0, changed: 4, mean_jaccard: 9 / 11 },
      "multihop-decompose": { queries: 3, identical_context: 0, changed: 3, mean_jaccard: 2 / 3 },
      "multihop-bridge": { queries: 4, identical_context: 2, changed: 2, mean_jaccard: (1 + 9 / 11 + 1 + 9 / 11) / 4 },
      "multihop-graph": { queries: 3, identical_context: 0, changed: 3, mean_jaccard: 9 / 11 },
    });
  });

  it("writes the exact diff metrics report (optional JSON artifact)", () => {
    const report = {
      generated_at: new Date().toISOString(),
      fixture: "synthetic-offline-ablation-dry",
      queries: QUERIES.length,
      categories: QUERIES.reduce<Record<string, number>>((acc, query) => { acc[query.category] = (acc[query.category] ?? 0) + 1; return acc; }, {}),
      summary: { O1: summarize("O1", rowsByArm.O1), ALL4: summarize("ALL4", rowsByArm.ALL4) },
      rows: { O1: rowsByArm.O1, ALL4: rowsByArm.ALL4 },
    };
    const target = process.env.SOTA_ABLATION_REPORT_JSON;
    if (target) writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
    if (target) console.log(JSON.stringify(report.summary, null, 2));
    expect(report.summary.ALL4.changed_rate).toBeGreaterThan(report.summary.O1.changed_rate);
  });
});
