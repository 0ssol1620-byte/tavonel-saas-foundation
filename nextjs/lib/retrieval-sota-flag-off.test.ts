import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runRetrievalPipeline } from "./retrieval-pipeline";
import {
  baseInput, createHarness, overlapReranker, unit, UNITS,
} from "./__fixtures__/sota-wiring/pipeline-harness";

// SOTAWIRE regression: with every SOTA switch off, runRetrievalPipeline is byte-identical to the base commit
// (a70ae8a7). Each scenario records the pipeline's whole result AND the exact PostgREST request sequence it
// made, so a changed DB call pattern fails as loudly as a changed ranking. The golden was captured by running
// this very file at the base commit (SOTAWIRE_WRITE_GOLDEN=<path>); this file imports nothing that is new
// in the SOTAWIRE branch, so it runs unchanged on both trees.
//
// "Off" is exercised three ways: `sota` absent, `sota: {}` and `sota` with every switch explicitly false.
// At the base commit the extra key is simply ignored, so all three must equal the same golden.

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(HERE, "__fixtures__", "sota-wiring", "flag-off-golden.json");

const harness = createHarness();
afterEach(() => harness.undo());

const FACET_UNITS = [
  ...UNITS,
  unit({ unit_id: "retrieval-unit-4", text: "Jean visited Lisbon last spring.", claim_ids: ["claim-jean"] }),
  unit({ unit_id: "retrieval-unit-5", text: "John visited Lisbon in the autumn.", claim_ids: ["claim-john"] }),
];

type Run = () => Promise<unknown>;
const scenarios: Record<string, (sota: Record<string, unknown> | undefined) => Run> = {
  baseline_reranker_reverses: (sota) => () => runRetrievalPipeline({ ...baseInput(), ...(sota ? { sota } : {}) } as never),
  reranker_overlap: (sota) => () => runRetrievalPipeline({ ...baseInput(), reranker: overlapReranker(), ...(sota ? { sota } : {}) } as never),
  no_embedder_no_reranker: (sota) => () => runRetrievalPipeline({ ...baseInput(), embedder: null, reranker: null, ...(sota ? { sota } : {}) } as never),
  facet_expansion_on: (sota) => async () => {
    harness.state.scenario.units = FACET_UNITS;
    harness.state.scenario.facetLexicalIds = ["retrieval-unit-4", "retrieval-unit-5"];
    return runRetrievalPipeline({ ...baseInput(), question: "Which city have both Jean and John visited?", facetExpansion: true, ...(sota ? { sota } : {}) } as never);
  },
  projected_viewer: (sota) => () => runRetrievalPipeline({
    ...baseInput(),
    projection: { kind: "partial", key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1 },
    ...(sota ? { sota } : {}),
  } as never),
  empty_fusion_abstains: (sota) => async () => {
    harness.state.scenario.lexicalIds = [];
    harness.state.scenario.denseIds = [];
    return runRetrievalPipeline({ ...baseInput(), ...(sota ? { sota } : {}) } as never);
  },
  question_too_short: (sota) => () => runRetrievalPipeline({ ...baseInput(), question: "ab", ...(sota ? { sota } : {}) } as never),
  multi_name_and_date_question: (sota) => async () => {
    harness.state.scenario.units = [
      ...UNITS,
      unit({ unit_id: "retrieval-unit-6", text: "On 2023-05-17 Caroline Smith and Melanie Jones met in 3 cities." }),
    ];
    harness.state.scenario.lexicalIds = ["retrieval-unit-6", "retrieval-unit-3"];
    return runRetrievalPipeline({ ...baseInput(), question: "When did Caroline Smith and Melanie Jones meet yesterday in 3 cities?", ...(sota ? { sota } : {}) } as never);
  },
};

const ALL_FALSE = {
  bm25: false, exact: false, chunk: false, claim: false, entity: false,
  mmr: false, packing: false, ppr: false, linkExpansion: false,
  multihop: { decompose: false, bridgeHop: false, graphDepth2: false },
};

async function capture(name: string, sota: Record<string, unknown> | undefined) {
  harness.reset();
  const result = await scenarios[name](sota)();
  // A 1024-float query vector is replaced by its length: the vector itself is the stub's constant.
  const body = JSON.stringify({ result, requests: harness.state.requests }, (key, value) => (value instanceof Set ? [...value].sort() : key === "p_query_embedding" && Array.isArray(value) ? `vector[${value.length}]` : value));
  // The one read the golden predates: with the native text gate on, units are selected with their anchor column.
  return JSON.parse(body.replaceAll("%2Csource_anchor", "")) as unknown;
}

describe("SOTAWIRE flag-off regression against the base commit", () => {
  beforeEach(() => harness.reset());

  if (process.env.SOTAWIRE_WRITE_GOLDEN) {
    it("writes the golden (base-commit capture only)", async () => {
      const golden: Record<string, unknown> = {};
      for (const name of Object.keys(scenarios)) golden[name] = await capture(name, undefined);
      writeFileSync(process.env.SOTAWIRE_WRITE_GOLDEN!, `${JSON.stringify(golden, null, 1)}\n`);
    });
    return;
  }

  it("the golden exists", () => expect(existsSync(GOLDEN)).toBe(true));
  const golden = existsSync(GOLDEN) ? (JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, unknown>) : {};

  for (const name of Object.keys(scenarios)) {
    for (const [label, sota] of [["sota absent", undefined], ["sota {}", {}], ["every switch false", ALL_FALSE]] as const) {
      it(`${name}: ${label} equals the base-commit golden (result and request sequence)`, async () => {
        expect(await capture(name, sota)).toEqual(golden[name]);
      });
    }
  }

  it("the golden is not vacuous: reranker and facet scenarios differ from each other", () => {
    expect(JSON.stringify(golden.baseline_reranker_reverses)).not.toBe(JSON.stringify(golden.no_embedder_no_reranker));
    expect(JSON.stringify(golden.facet_expansion_on)).toContain("facetQueryCount");
    expect(JSON.stringify(golden.empty_fusion_abstains)).toContain("no retrieval source returned a candidate");
  });
});

