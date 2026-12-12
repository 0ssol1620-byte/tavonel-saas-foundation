import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { selectRegisteredRetrievalModel } from "./retrieval-model-registry";
import { buildProductionRetrievalProfile, HOSTED_EMBEDDER_REGISTRY_ID, HOSTED_RERANKER_REGISTRY_ID } from "./retrieval-runtime-config";

/*
  The registry the production environment is given, checked as the runtime will read it.

  A malformed or stale entry does not fail loudly at deploy time: `selectRegisteredRetrievalModel`
  answers `REGISTRY_ENTRY_STALE` and the runtime quietly builds no adapter -- which is exactly the
  month-long degradation this cutover exists to end (deliverables/
  tavonel-gold-qa-benchmark-2026-12-12.md §3). So the file that goes into
  TAVONEL_RETRIEVAL_MODEL_REGISTRY_JSON is parsed here, by the same selector, against the profile
  production builds.
*/
const REGISTRY = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../docs/runbooks/retrieval-registry-2026-12-12.json"), "utf8"),
) as unknown;

// The cutover date, fixed so the test does not start failing on its own; a registry that needs a
// later `validUntil` is a new approval and a new file, not a moving test.
const AT_CUTOVER = new Date("2026-12-12T00:00:00.000Z");

// The file below is what the hosted deployment's env carries, so the profile under test must be
// the hosted one: naming the gateway host is what selects it.
beforeAll(() => { process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS = ".workers.dev"; });
afterAll(() => { delete process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS; });

describe("the production retrieval registry", () => {
  it("is an array of two entries, one per role", () => {
    expect(Array.isArray(REGISTRY)).toBe(true);
    const rows = REGISTRY as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.role).sort()).toEqual(["embedder", "reranker"]);
  });

  it("selects the embedder the production profile asks for", () => {
    const profile = buildProductionRetrievalProfile("pilot-proof");
    const selection = selectRegisteredRetrievalModel(
      REGISTRY,
      {
        registryId: HOSTED_EMBEDDER_REGISTRY_ID,
        role: "embedder",
        provider: profile.embedding.provider,
        model: profile.embedding.model,
        revision: profile.embedding.revision,
      },
      AT_CUTOVER,
    );
    expect(selection.reason).toBe("SELECTED");
    expect(selection.selected).toBe(true);
  });

  it("selects the reranker the production profile asks for", () => {
    const profile = buildProductionRetrievalProfile("pilot-proof");
    const reranker = profile.reranker!;
    const selection = selectRegisteredRetrievalModel(
      REGISTRY,
      {
        registryId: HOSTED_RERANKER_REGISTRY_ID,
        role: "reranker",
        provider: reranker.provider,
        model: reranker.model,
        revision: reranker.revision,
      },
      AT_CUTOVER,
    );
    expect(selection.reason).toBe("SELECTED");
    expect(selection.selected).toBe(true);
  });

  it("would not select an entry whose validUntil has passed -- the failure mode to avoid", () => {
    const profile = buildProductionRetrievalProfile("pilot-proof");
    const selection = selectRegisteredRetrievalModel(
      REGISTRY,
      {
        registryId: HOSTED_EMBEDDER_REGISTRY_ID,
        role: "embedder",
        provider: profile.embedding.provider,
        model: profile.embedding.model,
        revision: profile.embedding.revision,
      },
      new Date("2027-06-12T00:00:01.000Z"),
    );
    expect(selection.selected).toBe(false);
    // The price snapshot carries its own validity window and is checked first, so an expired entry
    // reports whichever of the two ran out; both mean "not selected", which is the point.
    expect(selection.reason).toMatch(/^REGISTRY_ENTRY_(STALE|PRICE_SNAPSHOT_INVALID)$/);
  });
});
