const playwrightPackage =
  process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } =
  "test" in playwrightModule ? playwrightModule : playwrightModule.default;

import { acceptEvidenceThroughUi, activateCandidateThroughUi } from "./support/workspace-review-actions";

type Page = {
  addInitScript: (
    fn: (...args: never[]) => unknown,
    arg: unknown
  ) => Promise<void>;
  route: (
    url: string,
    handler: (route: {
      fulfill: (options: { json?: unknown; status?: number; contentType?: string; body?: Uint8Array }) => Promise<void>;
      request: () => { headers: () => Record<string, string>; url: () => string };
    }) => Promise<void>
  ) => Promise<void>;
};

const collectionId = "collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const candidateManifest = `sha256:${"b".repeat(64)}`;
const activeManifest = `sha256:${"a".repeat(64)}`;
const outputSha = `sha256:${"d".repeat(64)}`;

function token() {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ sub: "44444444-4444-4444-4444-444444444444", role: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 })}.signature`;
}

async function installSession(page: Page) {
  await page.addInitScript(
    ({ accessToken }) => {
      const now = Math.floor(Date.now() / 1000);
      localStorage.setItem(
        "sb-test-auth-token",
        JSON.stringify({
          access_token: accessToken,
          token_type: "bearer",
          expires_in: 3600,
          expires_at: now + 3600,
          refresh_token: "e2e-refresh-token",
          user: {
            id: "44444444-4444-4444-4444-444444444444",
            aud: "authenticated",
            role: "authenticated",
            email: "foundation-e2e@example.invalid",
            app_metadata: {},
            user_metadata: {},
            created_at: new Date().toISOString(),
          },
        })
      );
    },
    { accessToken: token() }
  );
}

/*
  `reasons`: what a review_required candidate was held back for (default: one contradiction, which a person can clear;
  pass an OCR or integrity reason for a hold nobody can lift). `modelForReview`: serve the World read model for it, as the
  real route does for a candidate whose package reads, so the Activate button's own conditions can be exercised.
*/
async function mockWorkspace(
  page: Page, reviewRequired = false, artifactManifest = candidateManifest,
  options: { reasons?: string[]; modelForReview?: boolean } = {},
) {
  /*
   * On mount the workspace asks whether a compile run is still open, so a reloaded tab rejoins
   * it rather than starting a second one. Unanswered, that request 401s against the fake session
   * and the console assertions below trip on a failure that has nothing to do with the World.
   */
  await page.route("**/api/access/bootstrap", route =>
    route.fulfill({ json: { code: "ACCESS_READY", access: { source: "owner", accessPlan: "studio_access", billingExempt: true, expiresAt: null, limits: null, customerDataEnabled: true } } })
  );
  await page.route("**/api/compile-jobs", route =>
    route.fulfill({ json: { code: "OK", jobs: [] } })
  );
  // The shell's workspace switch notice lists the caller's workspaces on mount; none other to offer here.
  await page.route("**/api/workspaces/mine", route =>
    route.fulfill({ json: { workspaces: [] } })
  );
  // WO-WS-6: Home reads the active-World listing on mount; unanswered it 401s against the fake session.
  await page.route("**/api/v1/collections?**", route =>
    route.fulfill({ json: { code: "COLLECTIONS_LISTED", collections: [], page: { limit: 50, cursor: null, nextCursor: null } } })
  );
  await page.route("**/api/documents/*/source?**", route => {
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    return route.fulfill({ contentType: "application/pdf", body: sourcePreviewPdfFixture() });
  });
  await page.route("**/api/documents", route =>
    route.fulfill({ json: { documents: [] } })
  );
  // The Sources board reads the acting role on mount; unanswered it 401s against the fake session.
  await page.route("**/api/workspaces/mine", route =>
    route.fulfill({ json: { code: "OK", workspaces: [] } })
  );
  // The review clearances a contradiction-only hold is read against: none recorded, unless a spec routes its own.
  await page.route(`**/api/collections/${collectionId}/review-clearance?**`, route => {
    const manifestDigest = new URL(route.request().url()).searchParams.get("manifestDigest") ?? artifactManifest;
    const reasons = options.reasons ?? ["CONTRADICTION_CANDIDATE:claim-a:claim-b"];
    return route.fulfill({ json: {
      code: "OK", collectionId, manifestDigest, securityBlocked: false, activationOpen: false, verdictCode: "WORLD_CANDIDATE_REVIEW_OPEN", remaining: reasons,
      reasons: reasons.map(reasonKey => ({ reasonKey, reasonCode: reasonKey.split(":")[0], class: "reviewable", cleared: null })),
    } });
  });
  await page.route("**/api/v1/reviews**", route =>
    route.fulfill({ json: { code: "OK", decisions: [] } })
  );
  await page.route("**/api/billing/status", route =>
    route.fulfill({
      json: {
        account: {
          accessPlan: null,
          planCode: null,
          subscriptionStatus: "inactive",
          creditBalance: 0,
          lifetimeCreditsPurchased: 0,
          lifetimeCreditsReversed: 0,
          billingHold: false,
          paddleCustomerId: null,
          subscriptionCancelAt: null,
          updatedAt: null,
        },
      },
    })
  );
  await page.route(`**/api/collections/${collectionId}{,?*}`, route => {
    const selectedManifest = new URL(route.request().url()).searchParams.get("manifest") ?? artifactManifest;
    return route.fulfill({
      json: {
        candidatePromotion: false,
        artifactKey: `immutable/pilot-test/pilot-test/collections/${collectionId}/${selectedManifest.replace("sha256:", "")}/candidate-world.json`,
        artifact: {
          schemaVersion: "tavonel.collection_candidate.v1",
          collectionId,
          manifestDigest: selectedManifest,
          lifecycle: reviewRequired ? "review_required" : "candidate",
          candidatePromotion: false,
          reviewReasons: reviewRequired ? (options.reasons ?? ["CONTRADICTION_CANDIDATE:claim-a:claim-b"]) : [],
          sourceDocuments: [{ documentId: "doc-a" }, { documentId: "doc-b" }],
          coreExecution: {
            status: reviewRequired ? "review_required" : "completed",
            runtime: "tavonel-python-core-v2",
            worldStateId: "world-candidate-b",
            receipt: {
              requestId: "request-e2e",
              outputSha256: outputSha,
              candidatePromotion: false,
            },
          },
          directoryPlan: [
            { path: "knowledge", kind: "topic", sourceIds: ["doc-a", "doc-b"] },
          ],
          validation: {
            status: reviewRequired ? "review_required" : "passed",
            counts: {
              documents: 2,
              topics: 1,
              entities: 2,
              claims: 2,
              evidence: 2,
              relations: 1,
              packageFiles: 7,
            },
          },
          package: {
            roots: {},
            files: [
              { path: "ontology/knowledge.jsonld" },
              { path: "ontology/knowledge.ttl" },
              { path: "graph/nodes.csv" },
              { path: "graph/relationships.csv" },
            ],
          },
        },
      },
    });
  });
  await page.route(`**/api/collections/${collectionId}/world`, route =>
    route.fulfill({
      json: {
        code: "OK",
        activeWorld: {
          collectionId,
          manifestDigest: activeManifest,
          revision: 2,
          updatedAt: "2026-08-29T12:00:00Z",
          worldStateId: "world-active-a",
          candidateObjectKey: `immutable/pilot-test/pilot-test/collections/${collectionId}/${"a".repeat(64)}/candidate-world.json`,
          coreOutputSha256: `sha256:${"c".repeat(64)}`,
        },
        versions: [
          {
            manifest_digest: activeManifest,
            world_state_id: "world-active-a",
            lifecycle_status: "active",
            first_promoted_at: "2026-08-28T12:00:00Z",
            last_activated_at: "2026-08-29T12:00:00Z",
            activation_count: 1,
          },
          {
            manifest_digest: `sha256:${"e".repeat(64)}`,
            world_state_id: "world-retained-e",
            lifecycle_status: "superseded",
            first_promoted_at: "2026-08-27T12:00:00Z",
            last_activated_at: "2026-08-27T12:00:00Z",
            activation_count: 1,
          },
        ],
      },
    })
  );
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, async route => {
    expect(route.request().headers().authorization).toMatch(/^Bearer \S+$/);
    const manifest = new URL(route.request().url()).searchParams.get("manifest") ?? artifactManifest;
    await route.fulfill({ json: { model: reviewRequired && !options.modelForReview ? null : { ...worldModel, world: { ...worldModel.world, manifestDigest: manifest, status: manifest === activeManifest ? "active" : "candidate" } } } });
  });
  await page.route(`**/api/collections/${collectionId}/ask`, route =>
    route.fulfill({
      json: {
        code: "GROUNDED_ANSWER",
        status: "grounded",
        reason: null,
        answer: "2026년 분기 매출은 120억원으로 증가했습니다.",
        citations: [
          {
            evidenceId: "evidence-1",
            sourceId: "source-1",
            sourceVersionId: "version-1",
            pageNumber1: 2,
            bbox1000: [100, 200, 900, 300],
            authority: "official",
            authorityTier: "official",
            relevance: 1.25,
            claimIds: ["claim-1"],
            entityIds: ["entity-1"],
            relevanceBreakdown: {
              lexical: 1,
              graph: 0.5,
              temporal: 0.5,
              authority: 0.75,
            },
            excerpt: "2026년 분기 매출은 120억원으로 증가했습니다.",
          },
        ],
        receipt: {
          collectionId,
          manifestDigest: activeManifest,
          retrieval: "adaptive-multilingual-region-v2",
          outputSha256: `sha256:${"f".repeat(64)}`,
        },
      },
    })
  );
}

/*
  A compiled World small enough to reason about and large enough to draw.

  One document, the two topics it discusses, the entity one of those mentions and a claim -- five
  objects across one cluster, which is what `layoutWorldGraph` needs to produce rings, and what
  the table needs in order to print a relation with a real predicate and a real other end. The
  labels are deliberately unlike each other so an assertion cannot pass on the wrong row.
*/
const worldModel = {
  schemaVersion: "tavonel.world_read_model.v1",
  contract: { origin: "compiled_artifact", deterministicSample: false, realObjectsOnly: true, missingData: "not_yet" },
  world: { id: collectionId, manifestDigest: candidateManifest, status: "candidate", revision: 2 },
  objects: [
    { id: "object-doc", stableKey: "doc", label: "Annual filing", type: "Document", status: "active", aliases: [], claims: [], relations: ["relation-topic", "relation-segment"], evidenceRefs: ["evidence-1"], sourceVersions: ["version-1"], firstSeen: "not_yet", lastChanged: "not_yet", readState: "read" },
    { id: "object-topic", stableKey: "topic", label: "Quarterly revenue", type: "Topic", status: "active", aliases: [], claims: [], relations: ["relation-topic", "relation-entity"], evidenceRefs: ["evidence-1"], sourceVersions: ["version-1"], firstSeen: "not_yet", lastChanged: "not_yet", readState: "read" },
    { id: "object-segment", stableKey: "segment", label: "Reportable segments", type: "Topic", status: "active", aliases: [], claims: [], relations: ["relation-segment"], evidenceRefs: [], sourceVersions: ["version-1"], firstSeen: "not_yet", lastChanged: "not_yet", readState: "read" },
    { id: "object-entity", stableKey: "entity", label: "Apple Inc.", type: "Entity", status: "active", aliases: [], claims: [], relations: ["relation-entity"], evidenceRefs: [], sourceVersions: ["version-1"], firstSeen: "not_yet", lastChanged: "not_yet", readState: "read" },
    { id: "object-claim", stableKey: "claim", label: "Revenue rose year over year", type: "Claim", status: "active", aliases: [], claims: [], relations: [], evidenceRefs: ["evidence-1"], sourceVersions: ["version-1"], firstSeen: "not_yet", lastChanged: "not_yet", readState: "read" },
  ],
  relations: [
    { id: "relation-topic", subject: "object-doc", predicate: "discusses_topic", object: "object-topic", evidenceRefs: ["evidence-1"], version: "1", status: "active" },
    { id: "relation-segment", subject: "object-doc", predicate: "discusses_topic", object: "object-segment", evidenceRefs: [], version: "1", status: "active" },
    { id: "relation-entity", subject: "object-topic", predicate: "mentions_entity", object: "object-entity", evidenceRefs: [], version: "1", status: "active" },
  ],
  evidence: [
    { id: "evidence-1", sourceId: "doc-a", sourceVersionId: "version-1", page: 2, bbox: [100, 200, 900, 300], blockId: "block-1", excerpt: "Total net sales increased.", authority: "official", digest: `sha256:${"1".repeat(64)}` },
  ],
  directory: [{ path: "Topics/quarterly-revenue.md", kind: "topic", sourceIds: ["doc-a"] }],
  ontology: { classes: [], properties: [], hierarchy: "not_yet", exports: [] },
  history: [],
  files: [],
  signature: "not_yet",
  review: { state: "not_yet", reasons: [], evidenceRefs: [], impact: {
    state: "not_yet", affectedObjectIds: [],
    claims: { state: "not_yet", reason: "No review decision is pending." },
    relations: { state: "not_yet", reason: "No review decision is pending." },
    answerCaches: { state: "not_yet", reason: "Answer-cache impact is not materialized in the compiled artifact." },
    activeWorldObjects: { state: "read", value: 0 },
    researchImpactPath: { status: "research", state: "not_yet", reason: "Selective impact-aware recompilation is a research lens, not a compiled fact." },
  }, receipt: { state: "not_yet", reason: "No review decision has been recorded." } },
};

/**
 * Serve the World above instead of the `null` `mockWorkspace` installs. Registered after it, and
 * Playwright matches the most recently added handler first.
 */
async function withCompiledWorld(page: Page, manifest = candidateManifest) {
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => route.fulfill({ json: { model: { ...worldModel, world: { ...worldModel.world, manifestDigest: manifest, status: manifest === activeManifest ? "active" : "candidate" } } } }));
}

const NARROW_STAGE_MAX = 820;

type Locator = { click: (options?: { timeout?: number }) => Promise<void>; count: () => Promise<number>; getByRole: (role: string, options?: { name?: string | RegExp; exact?: boolean }) => Locator };
type UiPage = Pick<Locator, "getByRole"> & { locator: (selector: string) => Locator };

/* Review never picks evidence for the reviewer: every decision starts from an explicit choice. */
async function chooseReviewEvidence(page: UiPage, excerpt: RegExp) {
  await page.locator('section[aria-labelledby="review-comparison-title"]').getByRole("button", { name: excerpt }).click();
}

/* Selects an object through the graph's list reading, which every viewport and motion setting can reach. */
async function selectListedObject(page: UiPage, label: string) {
  await page.getByRole("tab", { name: "Graph", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search" })).toBeVisible();
  const table = page.getByRole("table", { name: /Compiled objects and the relations/ });
  // The view flips to the table after mount at narrow or reduced-motion settings, so retry instead of reading count() once.
  await expect(async () => {
    if (await table.count() === 0) await page.getByRole("button", { name: "Table", exact: true }).click({ timeout: 1_000 });
    await expect(table).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await table.getByRole("button", { name: label, exact: true }).click();
}

/*
  The same World with one object bound to three resolvable records across two sources, one object
  bound only to an id this revision does not hold, and one bound to nothing.
*/
const boundEvidenceModel = {
  ...worldModel,
  objects: worldModel.objects.map(object => ({
    ...object,
    evidenceRefs: object.id === "object-claim" ? ["evidence-1", "evidence-page-one", "evidence-other-source"]
      : object.id === "object-entity" ? ["evidence-missing"]
      : object.evidenceRefs,
  })),
  evidence: [
    ...worldModel.evidence,
    { ...worldModel.evidence[0], id: "evidence-page-one", page: 1, bbox: [50, 60, 700, 160], blockId: "block-2", excerpt: "Segment revenue table, page one." },
    { ...worldModel.evidence[0], id: "evidence-other-source", sourceId: "doc-b", sourceVersionId: "version-2", page: 1, bbox: [10, 20, 500, 400], blockId: "block-3", excerpt: "Other filing confirms the increase." },
  ],
};

for (const action of ["activation", "rollback"] as const) {
  test(`${action} lost response preserves input and reports an uncertain outcome`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await installSession(page);
    await mockWorkspace(page);
    let requests = 0;
    const endpoint = action === "activation" ? "promote" : "world/rollback";
    await page.route(`**/api/collections/${collectionId}/${endpoint}`, async route => {
      requests++;
      await route.abort("connectionfailed");
    });
    await page.goto(`/workspace/review?collection=${collectionId}`);
    const reason = page.getByLabel(action === "activation" ? "Human review record" : "Rollback reason");
    await reason.fill("Synthetic review of retained source evidence.");
    const button = page.getByRole("button", { name: action === "activation" ? "Activate reviewed candidate" : "Rollback to this version" });
    // The confirmation is an in-page dialog now (WO-WS-1): accept it with its consequence-named button.
    await button.click();
    await page.getByRole("dialog").getByRole("button", { name: action === "activation" ? "Activate this candidate" : "Roll back the active pointer", exact: true }).click();
    await expect(page.getByText(`The ${action} response could not be confirmed.`, { exact: false })).toBeVisible();
    await expect(page.getByText("the active pointer may have changed.", { exact: false })).toBeVisible();
    await expect(reason).toHaveValue("Synthetic review of retained source evidence.");
    await expect(button).toBeEnabled();
    expect(requests).toBe(1);
    expect(errors).toEqual([]);
    await testInfo.attach(`uncertain-${action}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
  });
}

test("a lost correction response retains the proposed edit and never announces a recorded decision", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  await withCompiledWorld(page);
  let requests = 0;
  await page.route("**/api/v1/reviews", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    requests++;
    if (requests === 1) return route.abort("connectionfailed");
    await route.fulfill({ json: { resultingManifestDigest: `sha256:${"d".repeat(64)}` } });
  });
  await page.route(`**/api/collections/${collectionId}?manifest=**`, route => route.abort("connectionfailed"));
  await page.goto(`/workspace/review?collection=${collectionId}`);
  await chooseReviewEvidence(page, /Total net sales increased/);
  await page.getByRole("button", { name: "Correct", exact: true }).click();
  await page.getByLabel("What should it say?").fill("Corrected synthetic source label");
  await page.getByLabel("What needs to change?").fill("The synthetic source supports this corrected label.");
  const submit = page.getByRole("button", { name: "Correct and compile a new candidate" });
  await submit.click();
  await expect(page.getByText("The review response could not be confirmed.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("What should it say?")).toHaveValue("Corrected synthetic source label");
  await expect(page.getByLabel("What needs to change?")).toHaveValue("The synthetic source supports this corrected label.");
  await expect(submit).toBeEnabled();
  expect(requests).toBe(1);
  // The decision can be recorded while the subsequent candidate read fails.
  // Keep the proposed edit available rather than clearing it before that read.
  await submit.click();
  await expect.poll(() => requests).toBe(2);
  await expect(submit).toBeEnabled();
  await expect(page.getByLabel("What should it say?")).toHaveValue("Corrected synthetic source label");
  await expect(page.getByLabel("What needs to change?")).toHaveValue("The synthetic source supports this corrected label.");
  expect(errors).toEqual([]);
  await testInfo.attach("uncertain-correction", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});

test("Ask connection failure retains the question and allows an explicit grounded retry", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  let requests = 0;
  await page.route(`**/api/collections/${collectionId}/ask`, async route => {
    requests++;
    if (requests === 1) return route.abort("connectionfailed");
    await route.fallback();
  });
  await page.goto(`/workspace/ask?collection=${collectionId}`);
  await page.getByLabel("Question").fill("What changed in quarterly revenue?");
  const submit = page.getByRole("button", { name: "Ask the active World" });
  await submit.click();
  await expect(page.getByText("The answer response could not be read.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Question")).toHaveValue("What changed in quarterly revenue?");
  await expect(page.getByText("Grounded answer", { exact: true })).toHaveCount(0);
  await expect(submit).toBeEnabled();
  expect(requests).toBe(1);
  await submit.click();
  await expect(page.getByText("Grounded answer", { exact: true })).toBeVisible();
  expect(requests).toBe(2);
  expect(errors).toEqual([]);
});

/*
  An overflowing compiled answer and the source regions it may open.

  The read model is built the way world-read-model.ts builds it: region id
  `${evidenceId}:${chunkId}`, blockId = chunkId. Two regions of one cited evidence id share page 2,
  so only the exact box can choose between them -- and the bare-id or sourceId+page lookups this
  replaced would have opened the top one, or nothing. The citations have the shape the compiled
  route returns (answerFromContextPacket): no sourceId, no relevance, a box that may be null.
*/
function askRegion(evidenceId: string, blockId: string, bbox: [number, number, number, number], excerpt: string) {
  return { id: `${evidenceId}:${blockId}`, sourceId: "doc-a", sourceVersionId: "version-1", page: 2, bbox, blockId, excerpt, authority: "official", digest: `sha256:${"1".repeat(64)}` };
}

const overflowAskModel = {
  ...worldModel,
  evidence: [
    askRegion("evidence-a", "block-top", [100, 200, 900, 300], "Top region of page two."),
    askRegion("evidence-a", "block-bottom", [100, 600, 900, 700], "Bottom region of page two."),
    askRegion("evidence-nobox", "block-nobox", [100, 800, 900, 900], "Region whose citation carries no box."),
    askRegion("evidence-twin", "block-twin-1", [100, 400, 900, 500], "First twin region."),
    askRegion("evidence-twin", "block-twin-2", [100, 400, 900, 500], "Second twin region."),
  ],
};

function compiledCitation(evidenceId: string, unitId: string, bbox1000: [number, number, number, number] | null) {
  return {
    evidenceId, evidenceIds: [evidenceId], unitId, sourceVersionId: "version-1", pageNumber1: 2, bbox1000,
    authority: "official", claimIds: [], entityIds: [], excerpt: `Cited excerpt ${unitId}.`,
    retrieval: { lexicalRank: 1, denseRank: null, structureRank: null, rerankerScore: null },
  };
}

/*
  The page decides the language, not the browser (founder, 2026-11-10): the workspace is English, so a
  ko-KR browser reads the same English copy. Both browser locales run below to hold that.
*/
const ASK_OVERFLOW_COPY = {
  "en-US": {
    result: "The selected evidence is too long for a complete answer, so no partial answer is shown. Open a cited source region below where one is available, or ask a narrower question.",
    action: "Ask a narrower question",
    unavailable: "This cited source region cannot be opened: the active World has no single region matching its evidence, version, page and box. The citation stays listed; no location is guessed.",
    unverified: "This cited source region cannot be opened here: the loaded World is not confirmed as the same collection and revision that answered this question, or is still loading. The citation stays listed; no location is guessed.",
    missing: "unavailable",
  },
} as const;

/*
  The overflow answer above, answered by the active World, against whichever manifest the page
  selects: the read model of every manifest holds the same regions, so only World identity can
  tell an answering World from a candidate beside it. Source reads and served manifests are recorded.
*/
async function routeOverflowAsk(page: Page, reads: string[], served: string[]) {
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, async route => {
    expect(route.request().headers().authorization).toMatch(/^Bearer \S+$/);
    const manifest = new URL(route.request().url()).searchParams.get("manifest");
    await route.fulfill({ json: { model: { ...overflowAskModel, world: { ...overflowAskModel.world, manifestDigest: manifest, status: manifest === activeManifest ? "active" : "candidate" } } } });
    served.push(manifest ?? "");
  });
  await page.route(`**/api/collections/${collectionId}/ask`, route => route.fulfill({
    json: {
      code: "ANSWER_ABSTAINED",
      retrievalPath: "compiled-retrieval-v1",
      answerMode: "evidence_excerpts",
      status: "abstained",
      answer: "",
      reason: "EVIDENCE_EXCEEDS_ANSWER_LIMIT",
      citations: [
        compiledCitation("evidence-a", "unit-bottom", [100, 600, 900, 700]),
        compiledCitation("evidence-nobox", "unit-nobox", null),
        compiledCitation("evidence-twin", "unit-twin", [100, 400, 900, 500]),
        compiledCitation("evidence-missing", "unit-missing", [100, 200, 900, 300]),
      ],
      receipt: { collectionId, manifestDigest: activeManifest, retrieval: "bge-m3-v1", candidatePromotion: false, outputSha256: `sha256:${"f".repeat(64)}` },
    },
  }));
  await page.route("**/api/documents/*/source?**", route => {
    reads.push(route.request().url());
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    return route.fulfill({ contentType: "application/pdf", body: sourcePreviewPdfFixture() });
  });
}

for (const locale of ["en-US", "ko-KR"] as const) {
  test.describe(`overflowing compiled Ask in a ${locale} browser, on the English workspace`, () => {
    test.use({ locale });

    test("opens only the exactly bound source region and marks the rest unavailable", async ({ page }) => {
      const copy = ASK_OVERFLOW_COPY["en-US"];
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await installSession(page);
      // The selected revision is the active one, so the read model the resolver reads is the active World's.
      await mockWorkspace(page, false, activeManifest);
      await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => {
        expect(route.request().headers().authorization).toMatch(/^Bearer \S+$/);
        const manifest = new URL(route.request().url()).searchParams.get("manifest");
        return route.fulfill({ json: { model: { ...overflowAskModel, world: { ...overflowAskModel.world, manifestDigest: manifest, status: manifest === activeManifest ? "active" : "candidate" } } } });
      });
      await page.route(`**/api/collections/${collectionId}/ask`, route => {
        expect(route.request().headers().authorization).toMatch(/^Bearer /);
        return route.fulfill({
          json: {
            code: "ANSWER_ABSTAINED",
            retrievalPath: "compiled-retrieval-v1",
            answerMode: "evidence_excerpts",
            status: "abstained",
            answer: "",
            reason: "EVIDENCE_EXCEEDS_ANSWER_LIMIT",
            citations: [
              compiledCitation("evidence-a", "unit-bottom", [100, 600, 900, 700]),
              compiledCitation("evidence-nobox", "unit-nobox", null),
              compiledCitation("evidence-twin", "unit-twin", [100, 400, 900, 500]),
              // Same source, page and box as the top region, under an id this World does not hold.
              compiledCitation("evidence-missing", "unit-missing", [100, 200, 900, 300]),
            ],
            receipt: { collectionId, manifestDigest: activeManifest, retrieval: "bge-m3-v1", candidatePromotion: false, outputSha256: `sha256:${"f".repeat(64)}` },
          },
        });
      });
      const reads: string[] = [];
      await page.route("**/api/documents/*/source?**", route => {
        reads.push(route.request().url());
        expect(route.request().headers().authorization).toMatch(/^Bearer /);
        return route.fulfill({ contentType: "application/pdf", body: sourcePreviewPdfFixture() });
      });

      await page.goto(`/workspace/ask?collection=${collectionId}`);
      await page.getByLabel("Question").fill("When does the contract renew?");
      await page.getByRole("button", { name: "Ask the active World" }).click();
      const result = page.locator(".ask-result.abstained");
      await expect(result.getByText(copy.result, { exact: true })).toBeVisible();
      await expect(result.getByRole("button", { name: copy.action, exact: true })).toBeVisible();
      await expect(result.getByRole("button", { name: "Add the source that would answer this" })).toHaveCount(0);

      const citations = result.locator("ol > li");
      await expect(citations).toHaveCount(4);
      const [bound, unboxed, ambiguous, missing] = [0, 1, 2, 3].map(index => citations.nth(index));
      const open = (item: typeof bound) => item.getByRole("button", { name: "Open source region", exact: true });
      // Enabled only once the active read model has arrived, so the refusals below are not read before it.
      await expect(open(bound)).toBeEnabled();
      await expect(bound).toContainText("Page 2 · bbox [100, 600, 900, 700] · official");
      await expect(bound.getByText(copy.unavailable, { exact: true })).toHaveCount(0);
      // A null box renders a marker rather than breaking the list.
      await expect(unboxed).toContainText(`Page 2 · bbox ${copy.missing} · official`);
      for (const item of [unboxed, ambiguous, missing]) {
        await expect(open(item)).toBeDisabled();
        await expect(item.getByText(copy.unavailable, { exact: true })).toBeVisible();
      }
      for (const [item, evidenceId] of [[unboxed, "evidence-nobox"], [ambiguous, "evidence-twin"], [missing, "evidence-missing"]] as const) {
        await expect(item.locator("b")).toHaveText(evidenceId);
      }

      const inspector = page.getByRole("complementary", { name: "World selection inspector" });
      await expect(inspector).toHaveCount(0);
      expect(reads).toEqual([]);
      await open(bound).click();

      // World Studio opens on the bottom region, not the top one on the same page.
      await expect(inspector.getByRole("heading", { name: "Selected evidence", exact: true })).toBeVisible();
      await expect(inspector.locator(":scope > strong")).toHaveText("Untitled document");
      await expect(inspector.locator("dd")).toHaveText([/^ending VERSION1$/, "2", "[100, 600, 900, 700]"]);
      await expect(inspector.locator("blockquote")).toHaveText("Bottom region of page two.");
      await expect(page.getByRole("button", { name: /Bottom region of page two/ })).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("button", { name: /Top region of page two/ })).toHaveAttribute("aria-pressed", "false");
      // Through the existing authorized source read, for that region's own document and version.
      await expect(inspector.getByRole("group", { name: "Untitled document, page 2, exact evidence region", exact: true })).toHaveAttribute("data-state", "ready");
      await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
      expect(reads).toHaveLength(1);
      const read = new URL(reads[0]);
      expect(read.pathname).toBe("/api/documents/doc-a/source");
      expect(read.searchParams.get("version")).toBe("version-1");
      const canvasBox = await inspector.locator("canvas").boundingBox();
      const evidenceBox = await inspector.locator("[data-evidence-bbox]").boundingBox();
      expect(canvasBox).not.toBeNull();
      expect(evidenceBox).not.toBeNull();
      expect(Math.abs(evidenceBox!.y - (canvasBox!.y + canvasBox!.height * 0.6))).toBeLessThan(2);
      expect(Math.abs(evidenceBox!.height - canvasBox!.height * 0.1)).toBeLessThan(2);
      expect(pageErrors).toEqual([]);
    });

    test("opens nothing from a selected candidate beside the active World that answered, though its regions are identical", async ({ page }) => {
      const copy = ASK_OVERFLOW_COPY["en-US"];
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await installSession(page);
      // The candidate is selected; the receipt names the active manifest.
      await mockWorkspace(page);
      const reads: string[] = [];
      const served: string[] = [];
      await routeOverflowAsk(page, reads, served);

      await page.goto(`/workspace/ask?collection=${collectionId}`);
      await expect.poll(() => served).toContain(candidateManifest);
      await page.getByLabel("Question").fill("When does the contract renew?");
      await page.getByRole("button", { name: "Ask the active World" }).click();
      const result = page.locator(".ask-result.abstained");
      await expect(result.getByText(copy.result, { exact: true })).toBeVisible();
      const citations = result.locator("ol > li");
      await expect(citations).toHaveCount(4);
      for (const index of [0, 1, 2, 3]) {
        const item = citations.nth(index);
        await expect(item.getByRole("button", { name: "Open source region", exact: true })).toBeDisabled();
        // Identity, not region absence: the same-World refusal copy is not shown.
        await expect(item.getByText(copy.unverified, { exact: true })).toBeVisible();
        await expect(item.getByText(copy.unavailable, { exact: true })).toHaveCount(0);
      }
      await expect(page.getByRole("complementary", { name: "World selection inspector" })).toHaveCount(0);
      expect(served.every(manifest => manifest === candidateManifest)).toBe(true);
      expect(reads).toEqual([]);
      expect(pageErrors).toEqual([]);
    });

    test("closes an opened source region when a new question clears the answer, and does not reopen it", async ({ page }) => {
      const copy = ASK_OVERFLOW_COPY["en-US"];
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await installSession(page);
      await mockWorkspace(page, false, activeManifest);
      const reads: string[] = [];
      await routeOverflowAsk(page, reads, []);
      // The second answer is held until the cleared state has been checked; nothing is timed.
      let asks = 0;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route(`**/api/collections/${collectionId}/ask`, async route => {
        asks++;
        if (asks > 1) await held;
        await route.fallback();
      });

      await page.goto(`/workspace/ask?collection=${collectionId}`);
      await page.getByLabel("Question").fill("When does the contract renew?");
      const submit = page.getByRole("button", { name: "Ask the active World" });
      await submit.click();
      const result = page.locator(".ask-result.abstained");
      const bound = result.locator("ol > li").first();
      const open = bound.getByRole("button", { name: "Open source region", exact: true });
      await expect(open).toBeEnabled();
      await open.click();
      const inspector = page.getByRole("complementary", { name: "World selection inspector" });
      await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
      expect(reads).toHaveLength(1);

      await submit.click();
      await expect.poll(() => asks).toBe(2);
      await expect(result).toHaveCount(0);
      await expect(inspector).toHaveCount(0);
      release();
      await expect(result.getByText(copy.result, { exact: true })).toBeVisible();
      // Same World again: the region is openable, but the earlier one is not reopened on its own.
      await expect(open).toBeEnabled();
      await expect(inspector).toHaveCount(0);
      expect(reads).toHaveLength(1);
      expect(pageErrors).toEqual([]);
    });

    test("closes an opened source region as soon as the selection moves to another revision", async ({ page }) => {
      const copy = ASK_OVERFLOW_COPY["en-US"];
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await installSession(page);
      await mockWorkspace(page, false, activeManifest);
      const reads: string[] = [];
      const served: string[] = [];
      await routeOverflowAsk(page, reads, served);

      await page.goto(`/workspace/ask?collection=${collectionId}&manifest=${encodeURIComponent(activeManifest)}`);
      await page.getByLabel("Question").fill("When does the contract renew?");
      await page.getByRole("button", { name: "Ask the active World" }).click();
      const result = page.locator(".ask-result.abstained");
      const bound = result.locator("ol > li").first();
      const open = bound.getByRole("button", { name: "Open source region", exact: true });
      await expect(open).toBeEnabled();
      await open.click();
      const inspector = page.getByRole("complementary", { name: "World selection inspector" });
      await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
      expect(reads).toHaveLength(1);

      /*
        The active-pointer read that would clear the answer is held, so the candidate's read model
        (identical regions) arrives while the active World's answer is still on screen: only the
        identity gate stands between the remembered region and a candidate source read.
      */
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route(`**/api/collections/${collectionId}/world`, async route => {
        await held;
        await route.fallback();
      });
      // Browser history selects the revision, as this file's revision-history tests drive it.
      await page.evaluate(url => { history.pushState(null, "", url); dispatchEvent(new PopStateEvent("popstate")); }, `/workspace/ask?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
      await expect.poll(() => served).toContain(candidateManifest);
      await expect(inspector).toHaveCount(0);
      await expect(open).toBeDisabled();
      await expect(bound.getByText(copy.unverified, { exact: true })).toBeVisible();
      await expect(bound.getByText(copy.unavailable, { exact: true })).toHaveCount(0);
      expect(reads).toHaveLength(1);
      release();
      await expect(result).toHaveCount(0);
      await expect(inspector).toHaveCount(0);
      expect(reads).toHaveLength(1);
      expect(pageErrors).toEqual([]);
    });
  });
}

test("a first candidate does not claim consumers are reading a previous active World", async ({ page }, testInfo) => {
  await installSession(page);
  await mockWorkspace(page);
  await page.route(`**/api/collections/${collectionId}/world`, route =>
    route.fulfill({ status: 404, json: { code: "ACTIVE_WORLD_NOT_FOUND" } })
  );
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route =>
    route.fulfill({ json: { model: {
      ...worldModel,
      world: { ...worldModel.world, status: "candidate", revision: null },
      freshness: {
        observedAt: "2026-09-10T08:00:00.000Z",
        processedAt: "2026-09-10T09:30:00.000Z",
        reviewedAt: null,
        activatedAt: null,
        activeManifestDigest: null,
        candidateAwaitingActivation: true,
        candidateManifestDigest: candidateManifest,
      },
    } } })
  );
  await page.goto(`/workspace/world?collection=${collectionId}`);
  const freshness = page.locator('[aria-labelledby="world-freshness-title"]');
  await expect(freshness).toContainText("no active World exists for Ask, API or MCP to read");
  await expect(freshness).not.toContainText("previous active World");
  await expect(page.getByText("Compiled candidate loaded. Its required package entries and state were checked.")).toBeVisible();
  await expect(page.locator('[aria-labelledby="world-studio-title"]')).toContainText("Inspect this candidate before activation");
  await page.screenshot({ path: testInfo.outputPath("first-candidate-freshness.png"), fullPage: true });
});

test("reopening the active World does not label it as a waiting candidate", async ({ page }, testInfo) => {
  await installSession(page);
  await mockWorkspace(page, false, activeManifest);
  await withCompiledWorld(page, activeManifest);
  await page.goto(`/workspace/world?collection=${collectionId}`);
  await expect(page.getByText("Active World loaded. Its required package entries and state were checked.")).toBeVisible();
  await expect(page.locator('[aria-labelledby="world-studio-title"]')).toContainText("Inspect the current World first");
  await expect(page.getByText("Compiled candidate loaded.")).toHaveCount(0);
  await expect(page.getByText("This is the compiled package structure. Activation is a separate, recorded human decision.")).toBeVisible();
  await expect(page.getByText("Nothing here is activated as the live World")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("active-world-state.png"), fullPage: true });
});

test("a review-required package is not announced as activatable", async ({ page }, testInfo) => {
  await installSession(page);
  await mockWorkspace(page, true);
  await page.goto(`/workspace/world?collection=${collectionId}`);
  await expect(page.getByText("Review-required package loaded. Its required package entries and state were checked. A version held back for a problem with its files cannot be activated from the workspace; one held back only for contradictions can be, once you review and accept each one. Its reasons are in the review queue above.")).toBeVisible();
  await expect(page.getByText("Compiled candidate loaded.")).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="world-studio-title"]')).toContainText("A readable compiled model appears here when one is available.");
  await page.screenshot({ path: testInfo.outputPath("review-required-state.png"), fullPage: true });
});

test("an unreadable active pointer is reported instead of guessing candidate state", async ({ page }) => {
  await installSession(page);
  await mockWorkspace(page);
  await page.route(`**/api/collections/${collectionId}/world`, route =>
    route.fulfill({ status: 503, json: { code: "WORLD_STORE_UNAVAILABLE" } })
  );
  await page.goto(`/workspace/world?collection=${collectionId}`);
  await expect(page.getByText(/Active world verification failed/)).toBeVisible();
  await expect(page.getByText("Compiled candidate loaded.")).toHaveCount(0);
});

// Deterministic two-page PDF fixture for renderer mechanics, not product evidence.
function sourcePreviewPdfFixture() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 6 0 R >>",
    ...["1 0 0 rg 20 20 100 100 re f", "0 0 1 rg 50 50 100 100 re f"].map(content => `<< /Length ${content.length} >>\nstream\n${content}\nendstream`),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 7\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

test("source preview reuses bytes across pages and clears the previous document before a new read", async ({ page }, testInfo) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  const model = structuredClone(worldModel);
  model.evidence.push(
    { ...model.evidence[0], id: "evidence-page-one", page: 1, excerpt: "Preview fixture page one." },
    { ...model.evidence[0], id: "evidence-other-source", sourceId: "doc-b", page: 1, excerpt: "Preview fixture other source." },
  );
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => route.fulfill({ json: { model } }));
  let reads = 0;
  let finishOther: (() => void) | undefined;
  const otherReady = new Promise<void>(resolve => { finishOther = resolve; });
  await page.route("**/api/documents/*/source?**", async route => {
    reads += 1;
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    if (route.request().url().includes("/doc-b/")) await otherReady;
    await route.fulfill({ contentType: "application/pdf", body: sourcePreviewPdfFixture() });
  });
  try {
    await page.goto(`/workspace/world?collection=${collectionId}`);
    await page.getByRole("tab", { name: "Evidence", exact: true }).click();
    await page.getByRole("button", { name: /Total net sales increased/ }).click();
    const inspector = page.getByRole("complementary", { name: "World selection inspector" });
    await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
    const pageTwoPixels = await inspector.locator("canvas").evaluate(canvas => (canvas as HTMLCanvasElement).toDataURL());
    await page.getByRole("button", { name: /Preview fixture page one/ }).click();
    await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
    const pageOnePixels = await inspector.locator("canvas").evaluate(canvas => (canvas as HTMLCanvasElement).toDataURL());
    expect(pageOnePixels).not.toBe(pageTwoPixels);
    expect(reads).toBe(1);
    await page.getByRole("button", { name: /Preview fixture other source/ }).click();
    await expect(inspector.getByText("Opening source page…")).toBeVisible();
    await expect(inspector.locator("canvas")).toHaveCount(0);
    finishOther!();
    await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
    expect(reads).toBe(2);
    const canvasBox = await inspector.locator("canvas").boundingBox();
    const evidenceBox = await inspector.locator('[data-evidence-bbox]').boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(evidenceBox).not.toBeNull();
    expect(Math.abs(evidenceBox!.y - (canvasBox!.y + canvasBox!.height * 0.2))).toBeLessThan(2);
    expect(Math.abs(evidenceBox!.height - canvasBox!.height * 0.1)).toBeLessThan(2);
    await page.screenshot({ path: testInfo.outputPath("source-preview.png"), fullPage: true });
    expect(pageErrors).toEqual([]);
  } finally { finishOther?.(); }
});

test("an object selected after evidence replaces it, and empty or missing refs never borrow it", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => route.fulfill({ json: { model: boundEvidenceModel } }));
  await page.goto(`/workspace/world?collection=${collectionId}`);
  const inspector = page.getByRole("complementary", { name: "World selection inspector" });
  const evidenceA = page.getByRole("button", { name: /Total net sales increased/ });
  const selectA = async () => {
    await page.getByRole("tab", { name: "Evidence", exact: true }).click();
    await evidenceA.click();
    await expect(inspector).toContainText("Selected evidence");
    await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
  };
  const expectNoBorrowedEvidence = async () => {
    await expect(inspector).toContainText("Selected object");
    await expect(inspector).not.toContainText("Selected evidence");
    await expect(inspector).not.toContainText("Total net sales increased.");
    await expect(inspector.locator("canvas")).toHaveCount(0);
  };

  // A -> object B with one resolvable ref: B is shown, not A.
  await selectA();
  await selectListedObject(page, "Annual filing");
  await expectNoBorrowedEvidence();
  await expect(inspector).toContainText("Annual filing");
  await expect(inspector.getByRole("button", { name: "Open evidence evidence-1, Untitled document page 2", exact: true })).toBeVisible();

  // A -> an object with no refs.
  await selectA();
  await selectListedObject(page, "Reportable segments");
  await expectNoBorrowedEvidence();
  await expect(inspector).toContainText("No evidence is bound to this object.");

  // A -> an object whose only ref is not in this revision: named, unresolved, and not openable.
  await selectA();
  await selectListedObject(page, "Apple Inc.");
  await expectNoBorrowedEvidence();
  await expect(inspector.locator('[data-state="unresolved"]')).toContainText("evidence-missing");
  await expect(inspector.locator('[data-state="unresolved"]')).toContainText("Not in this compiled World; no source is shown.");
  await expect(inspector.getByRole("button", { name: /evidence-missing/ })).toHaveCount(0);

  // Evidence after an object replaces the object.
  await page.getByRole("tab", { name: "Evidence", exact: true }).click();
  await expect(evidenceA).toHaveAttribute("aria-pressed", "false");
  await evidenceA.click();
  await expect(inspector).toContainText("Selected evidence");
  await expect(inspector).not.toContainText("Selected object");
  await expect(inspector).not.toContainText("Apple Inc.");
  expect(pageErrors).toEqual([]);
});

test("every evidence ref bound to an object opens that exact record from the keyboard", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => route.fulfill({ json: { model: boundEvidenceModel } }));
  const reads: string[] = [];
  await page.route("**/api/documents/*/source?**", route => {
    reads.push(route.request().url());
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    return route.fulfill({ contentType: "application/pdf", body: sourcePreviewPdfFixture() });
  });
  await page.goto(`/workspace/world?collection=${collectionId}`);
  const inspector = page.getByRole("complementary", { name: "World selection inspector" });
  const claim = boundEvidenceModel.objects.find(object => object.id === "object-claim")!;
  expect(claim.evidenceRefs).toHaveLength(3);
  for (const ref of claim.evidenceRefs) {
    const evidence = boundEvidenceModel.evidence.find(item => item.id === ref)!;
    await selectListedObject(page, claim.label);
    const control = inspector.getByRole("group", { name: "Evidence bound to this object" })
      .getByRole("button", { name: `Open evidence ${ref}, Untitled document page ${evidence.page}`, exact: true });
    await control.focus();
    await page.keyboard.press("Enter");
    // The control just pressed leaves the DOM; focus lands on the evidence it opened, not on the body.
    await expect(inspector.getByRole("heading", { name: "Selected evidence", exact: true })).toBeFocused();
    // UI-D (D-03): the reader names the document ("Untitled document" when this browser does not know its name), never its id.
    await expect(inspector.locator(":scope > strong")).toHaveText("Untitled document");
    await expect(inspector.locator(":scope > strong")).toHaveAttribute("title", /^Reference [0-9A-Z]+$/);
    await expect(inspector.locator("dd")).toHaveText([/^ending [0-9A-Z-]+$/, String(evidence.page), `[${evidence.bbox.join(", ")}]`]);
    await expect(inspector.locator("dd").first()).toHaveAttribute("title", evidence.sourceVersionId);
    await expect(inspector.locator("blockquote")).toHaveText(evidence.excerpt);
    await expect(inspector.getByRole("group", { name: `Untitled document, page ${evidence.page}, exact evidence region`, exact: true })).toHaveAttribute("data-state", "ready");
    const read = new URL(reads[reads.length - 1]);
    expect(read.pathname).toBe(`/api/documents/${evidence.sourceId}/source`);
    expect(read.searchParams.get("version")).toBe(evidence.sourceVersionId);
  }
  expect(pageErrors).toEqual([]);
});

test("a failed source preview retries the identical source and version", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  await withCompiledWorld(page);
  const reads: string[] = [];
  let releaseRetry: (() => void) | undefined;
  const retryHeld = new Promise<void>(resolve => { releaseRetry = resolve; });
  await page.route("**/api/documents/*/source?**", async route => {
    reads.push(route.request().url());
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    if (reads.length === 1) return route.fulfill({ status: 503, json: { code: "SOURCE_STORE_UNAVAILABLE" } });
    await retryHeld;
    return route.fulfill({ contentType: "application/pdf", body: sourcePreviewPdfFixture() });
  });
  try {
    await page.goto(`/workspace/world?collection=${collectionId}`);
    await page.getByRole("tab", { name: "Evidence", exact: true }).click();
    await page.getByRole("button", { name: /Total net sales increased/ }).click();
    const inspector = page.getByRole("complementary", { name: "World selection inspector" });
    const status = inspector.getByRole("status");
    await expect(inspector).toContainText("Preview unavailable · page 2");
    await expect(status).toHaveText("Preview unavailable · page 2");
    await expect(status).toHaveAttribute("aria-busy", "false");
    await expect(inspector.locator("canvas")).toHaveCount(0);
    expect(reads).toHaveLength(1);
    const retry = inspector.getByRole("button", { name: "Retry", exact: true });
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => reads.length).toBe(2);
    // While the retry is in flight its control stays where the keyboard left it, and says it is busy.
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute("aria-disabled", "true");
    await expect(status).toHaveText("Opening source page…");
    await expect(status).toHaveAttribute("aria-busy", "true");
    // A second press while loading does not start a duplicate read.
    await page.keyboard.press("Enter");
    releaseRetry!();
    await expect(inspector.locator('[data-state="ready"] canvas')).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(inspector.getByRole("heading", { name: "Selected evidence", exact: true })).toBeFocused();
    expect(reads).toHaveLength(2);
    expect(reads[1]).toBe(reads[0]);
    expect(new URL(reads[0]).pathname).toBe("/api/documents/doc-a/source");
    expect(new URL(reads[0]).searchParams.get("version")).toBe("version-1");
    expect(pageErrors).toEqual([]);
  } finally { releaseRetry?.(); }
});

test("a late source read cannot overwrite the object selected after it", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => route.fulfill({ json: { model: boundEvidenceModel } }));
  let entered = false;
  let settled = false;
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/documents/*/source?**", async route => {
    entered = true;
    await gate;
    // The page aborts this read when the selection moves; a refused fulfil is that abort.
    await route.fulfill({ contentType: "application/pdf", body: sourcePreviewPdfFixture() }).catch(() => undefined);
    settled = true;
  });
  try {
    await page.goto(`/workspace/world?collection=${collectionId}`);
    await page.getByRole("tab", { name: "Evidence", exact: true }).click();
    await page.getByRole("button", { name: /Total net sales increased/ }).click();
    const inspector = page.getByRole("complementary", { name: "World selection inspector" });
    await expect(inspector.getByText("Opening source page…")).toBeVisible();
    await expect.poll(() => entered).toBe(true);
    await selectListedObject(page, "Reportable segments");
    await expect(inspector).toContainText("Selected object");
    release!();
    await expect.poll(() => settled).toBe(true);
    // Let any late completion reach React before reading the inspector.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(inspector).toContainText("Reportable segments");
    await expect(inspector).not.toContainText("Selected evidence");
    await expect(inspector).not.toContainText("Total net sales increased.");
    await expect(inspector.locator("canvas")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  } finally { release?.(); }
});

test("Review decisions stay closed until evidence is chosen, and Clear closes them again", async ({ page }) => {
  await installSession(page);
  await mockWorkspace(page);
  await withCompiledWorld(page);
  let posts = 0;
  await page.route("**/api/v1/reviews", route => {
    if (route.request().method() !== "POST") return route.fallback();
    posts++;
    return route.fulfill({ status: 201, json: { code: "RECORDED" } });
  });
  await page.goto(`/workspace/review?collection=${collectionId}`);
  const comparison = page.locator('section[aria-labelledby="review-comparison-title"]');
  const evidenceCard = comparison.getByRole("button", { name: /Total net sales increased/ });
  const decisions = ["Accept", "Accept with note", "Correct", "Request change", "Reject"].map(name => comparison.getByRole("button", { name, exact: true }));
  const prompt = comparison.getByText("Select an evidence record above", { exact: false });

  // Nothing is chosen on arrival, so nothing can be decided.
  await expect(evidenceCard).toHaveAttribute("aria-pressed", "false");
  for (const decision of decisions) await expect(decision).toBeDisabled();
  await expect(prompt).toBeVisible();

  await evidenceCard.click();
  for (const decision of decisions) await expect(decision).toBeEnabled();
  await comparison.getByRole("button", { name: "Reject", exact: true }).click();
  await page.getByLabel("Why does this not match the source?").fill("Draft written against the chosen evidence record.");

  await comparison.getByRole("complementary", { name: "World selection inspector" }).getByRole("button", { name: "Clear", exact: true }).click();
  await expect(evidenceCard).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByLabel("Why does this not match the source?")).toHaveCount(0);
  await expect(comparison.getByRole("button", { name: "Record rejection" })).toHaveCount(0);
  for (const decision of decisions) await expect(decision).toBeDisabled();
  await expect(prompt).toBeVisible();

  // Choosing again starts a new decision; the cleared draft does not come back.
  await evidenceCard.click();
  await expect(page.getByLabel("Why does this not match the source?")).toHaveCount(0);
  expect(posts).toBe(0);
});

test("the workspace World offers the same composition as an accessible list", async ({ page }) => {
  /*
    §20 / program §36. The public Explore has had a parallel representation since it shipped and
    the authenticated World surface was reported as having none. It does have one -- the graph's
    table view -- but it started closed behind a toggle, and it printed each relation as
    `mentions_entity → object-7f3a`: a predicate nobody reads aloud pointing at an id nobody can
    resolve. Both halves are asserted here, because a listing that cannot be read is not the
    second reading §20 asks for.
  */
  await installSession(page);
  await mockWorkspace(page);
  await withCompiledWorld(page);
  await page.goto(`/workspace/world?collection=${collectionId}`);

  await page.getByRole("tab", { name: "Graph" }).click();
  // The lens nav renders before the World fetch lands, so wait for the graph controls -- they
  // exist only once a compiled model is in hand -- before asking which reading is on screen.
  await expect(page.getByRole("searchbox", { name: "Search" })).toBeVisible();
  const table = page.getByRole("table", { name: /Compiled objects and the relations/ });
  // The view can flip to the table after mount, so retry instead of reading count() once.
  await expect(async () => {
    if (await table.count() === 0) await page.getByRole("button", { name: "Table", exact: true }).click({ timeout: 1_000 });
    await expect(table).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });

  // Every drawn object is a row, and its own state -- type, evidence count -- is in words.
  const row = table.locator("tr", { hasText: "Annual filing" });
  await expect(row.getByRole("cell", { name: "Document", exact: true })).toBeVisible();
  // The relation in words, and the other end by its label rather than by its compiled id.
  await expect(row.getByRole("button", { name: "discusses topic → Quarterly revenue (1 evidence)" })).toBeVisible();
  await expect(row.getByRole("button", { name: "discusses topic → Reportable segments (0 evidence)" })).toBeVisible();
  await expect(table.locator("tbody")).not.toContainText("discusses_topic");
  await expect(table.locator("tbody")).not.toContainText("object-topic");

  // Selecting from the list is selecting: the inspector beside it follows the listing.
  await table.getByRole("button", { name: "Apple Inc.", exact: true }).click();
  const inspector = page.getByRole("complementary", { name: "World selection inspector" });
  await expect(inspector).toContainText("Apple Inc.");
  // The inspector's label is sentence case now -- mono caps are reserved for machine state, and
  // "Selected object" is a section label, not one. Same label, same place.
  await expect(inspector).toContainText("Selected object");
});

test("the World arrives as a list on a phone and for a reader who asked for stillness", async ({ page }) => {
  /*
    Program §36's mobile compact view, and §20's reduced-motion path, are the same decision here:
    a pan-and-zoom scatter plot beside a 320px inspector is not a composition a phone can use, and
    a reader who asked for stillness has asked for the still reading of this World too. Neither
    should have to find a toggle first.
  */
  const narrow = (page.viewportSize()?.width ?? 1440) <= NARROW_STAGE_MAX;
  await installSession(page);
  await mockWorkspace(page);
  await withCompiledWorld(page);
  await page.goto(`/workspace/world?collection=${collectionId}`);
  await page.getByRole("tab", { name: "Graph" }).click();
  // The lens nav renders before the World fetch lands, so wait for the graph controls -- they
  // exist only once a compiled model is in hand -- before asking which reading is on screen.
  await expect(page.getByRole("searchbox", { name: "Search" })).toBeVisible();

  const table = page.getByRole("table", { name: /Compiled objects and the relations/ });
  const graph = page.getByRole("group", { name: /Compiled world graph/ });
  // The project decides this, not the test: `reduced-motion` is a Playwright project, so ask the
  // browser rather than reading a project name that the config is free to rename.
  const reduced = await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  if (narrow || reduced) {
    await expect(table, "the list is what arrives, with no toggle to find").toBeVisible();
    await expect(graph).toHaveCount(0);
    // The reader can still ask for the picture; the default is a default, not a restriction.
    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await expect(graph).toBeVisible();
  } else {
    await expect(graph, "a desktop reader still arrives at the picture").toBeVisible();
    await expect(table).toHaveCount(0);
  }

  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, "the World surface is laid out inside the viewport").toBeLessThanOrEqual(1);
});

test("the compiled graph is one tab stop and walks under the arrow keys", async ({ page }) => {
  /*
    §20's keyboard obligation. Until now the only way into a node was a click on a circle, and
    the SVG carried role="img", which hides everything inside it from assistive technology --
    so the picture was mouse-only in the strict sense. One tab stop rather than one per node,
    because a compiled World can hold thousands of circles.
  */
  const narrow = (page.viewportSize()?.width ?? 1440) <= NARROW_STAGE_MAX;
  await installSession(page);
  await mockWorkspace(page);
  await withCompiledWorld(page);
  await page.goto(`/workspace/world?collection=${collectionId}`);
  await page.getByRole("tab", { name: "Graph" }).click();
  // The lens nav renders before the World fetch lands, so wait for the graph controls -- they
  // exist only once a compiled model is in hand -- before asking which reading is on screen.
  await expect(page.getByRole("searchbox", { name: "Search" })).toBeVisible();
  const graph = page.getByRole("group", { name: /Compiled world graph/ });
  await expect(async () => {
    if (await graph.count() === 0) await page.getByRole("button", { name: "Graph", exact: true }).click({ timeout: 1_000 });
    await expect(graph).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  if (narrow) return;

  const nodes = graph.locator("[data-node-id]");
  await expect(nodes).toHaveCount(worldModel.objects.length);
  // Exactly one node is reachable by Tab; the others are reached from it.
  expect(await nodes.evaluateAll(elements =>
    elements.filter(element => element.getAttribute("tabindex") === "0").length)).toBe(1);

  const first = nodes.first();
  const start = await first.getAttribute("data-node-id");
  await first.focus();
  // Focus is selection, so the inspector follows the keyboard the way it follows the pointer.
  await expect(first).toHaveAttribute("aria-pressed", "true");

  // Which direction reaches a neighbour depends on where the layout put them; that the arrows
  // move at all is the contract, and one of the four must.
  let moved: string | null = start;
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"]) {
    await page.keyboard.press(key);
    moved = await page.evaluate(() =>
      document.activeElement?.closest("[data-node-id]")?.getAttribute("data-node-id") ?? null);
    if (moved !== start) break;
  }
  expect(moved, "an arrow key moves the focus to another compiled object").not.toBe(start);
  await expect(graph.locator(`[data-node-id="${moved}"]`)).toHaveAttribute("aria-pressed", "true");
});

test("renders governed promotion, retained rollback and region-grounded Ask", async ({
  page,
}, testInfo) => {
  const browserErrors: string[] = [];
  const unauthorizedUrls: string[] = [];
  page.on("response", response => { if (response.status() === 401) unauthorizedUrls.push(response.url()); });
  // WO-FIRST5-P1: the AI last-request read is lazy, so neither Review nor Ask reads the key listing on load.
  const keyListReads: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/developer/keys") keyListReads.push(request.url()); });
  page.on("console", message => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  page.on("pageerror", error => browserErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  // Review and Ask are addressable surfaces. Exercise those routes directly so the same
  // contract is covered on desktop and on the condensed mobile rail.
  await page.goto(`/workspace/review?collection=${collectionId}`);

  await expect(page.getByText("ACTIVE · REVISION 2")).toBeVisible();
  const split = page.getByTestId("review-activation-split");
  await expect(split).toContainText("Review of this candidate");
  await expect(split).toContainText("Activation (separate approval)");
  await expect(split).toContainText("Recording a review does not activate");
  await expect(page.locator(".binding-list span", { hasText: "Sources" })).toContainText("2");
  await expect(page.locator(".binding-list span", { hasText: "Validation" })).toContainText("Passed");
  await expect(page.locator("body")).not.toContainText(candidateManifest);
  /*
    D31: the rendered verb is *activate*. The gate this asserts is unchanged -- the control is
    disabled until a human review record exists, and activating asks for a confirmation -- only
    the word on the button moved.
  */
  const activate = page.getByRole("button", {
    name: "Activate reviewed candidate",
  });
  await expect(activate).toBeDisabled();
  await page
    .getByLabel("Human review record")
    .fill("Verified ontology, graph and evidence bindings.");
  await expect(activate).toBeEnabled();
  // The confirmation is an in-page dialog now (WO-WS-1): it is seen, then dismissed with Cancel.
  await activate.click();
  const confirmation = page.getByRole("dialog");
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText("Activate this exact immutable candidate as the collection's current world?");
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const rollback = page.getByRole("button", {
    name: "Rollback to this version",
  });
  await expect(rollback).toBeDisabled();
  await page
    .getByLabel("Rollback reason")
    .fill("Incident review requires the retained world.");
  await expect(rollback).toBeEnabled();

  await page.goto(`/workspace/ask?collection=${collectionId}`);
  await page.getByLabel("Question").fill("분기 매출은 얼마인가요?");
  // One noun per concept: the World is capitalised, so the control reads "Ask the active World".
  await page.getByRole("button", { name: "Ask the active World" }).click();
  await expect(page.getByText("Grounded answer")).toBeVisible();
  // WO-FIRST5-P1: the citation's box sits in a native disclosure. Its summary is what a reader sees first,
  // and opening it shows the same page, box and authority as before.
  const sourceDetails = page.locator(".ask-result li summary", { hasText: "Page 2 · source details" });
  await expect(sourceDetails).toBeVisible();
  await expect(page.getByText("Page 2 · bbox [100, 200, 900, 300] · official")).toBeHidden();
  await sourceDetails.click();
  await expect(
    page.getByText("Page 2 · bbox [100, 200, 900, 300] · official")
  ).toBeVisible();
  await expect(page.getByText("Citations verified against the active World revision.")).toBeVisible();

  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
  expect(unauthorizedUrls).toEqual([]);
  expect(keyListReads).toEqual([]);
  // Asked for, it reads the listing once and says what it found.
  await page.route("**/api/developer/keys", route => route.fulfill({ json: { code: "OK", keys: [], remoteMcpKeys: [{ lastUsedAt: null }], truncated: { keys: false, remoteMcpKeys: false } } }));
  await page.getByRole("button", { name: "Check when your AI last asked" }).click();
  await expect(page.getByText("Your AI is connected and has not made a request yet.")).toBeVisible();
  expect(keyListReads).toHaveLength(1);
  expect(browserErrors).toEqual([]);
  await testInfo.attach("world-lifecycle", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

/*
  2026-12-10 (ADR-0011 amendment): a hold nobody can lift. An OCR (or integrity) reason is a defect of the package, so the
  contradiction-only path below does not apply to it: no clearance panel, no controls, and the same note as before.
*/
test("keeps review-required packages downloadable and promotion-closed", async ({
  page,
}, testInfo) => {
  const browserErrors: string[] = [];
  page.on("console", message => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  page.on("pageerror", error => browserErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page, true, candidateManifest, { reasons: ["OCR_TIMEOUT_OR_NETWORK:doc-a"] });
  await page.goto(`/workspace?collection=${collectionId}`);

  await expect(page.getByText("Review required", { exact: true })).toBeVisible();
  await expect(page.getByText("1 review reason needs a decision.")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("OCR_TIMEOUT_OR_NETWORK:doc-a");
  await expect(page.getByRole("button", { name: "Download signed knowledge package" })).toBeEnabled();
  // The signed download sits with the collection result on Home; the review record now has a
  // dedicated Review surface. Crossing those surfaces proves that review-required packages stay
  // downloadable while activation remains closed.
  // UI-D (D-01): Home no longer offers "Review & activate" for a result that cannot be activated; it says why.
  await expect(page.getByRole("button", { name: "Review & activate" })).toHaveCount(0);
  await page.getByRole("button", { name: "See why it is on hold" }).first().click();
  // The closed gate is the same gate: no activation controls, and the screen says what happens instead.
  await expect(page.getByRole("button", { name: "Activate reviewed candidate" })).toHaveCount(0);
  await expect(page.getByLabel("Human review record")).toHaveCount(0);
  const hold = page.getByTestId("review-required-activation-note");
  await expect(hold).toContainText("What you can do now.");
  await expect(hold).toContainText("cannot be activated from the workspace");
  await expect(hold.getByRole("link", { name: "Send us this reference" })).toBeVisible();
  await expect(page.getByTestId("review-clearance")).toHaveCount(0);

  expect(browserErrors).toEqual([]);
  await testInfo.attach("review-required-gate", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

/*
  2026-12-10 (ADR-0011 amendment). A candidate held back only for contradictions is not a dead end: a person reviews each
  reason, in their own words, one at a time, and only when every reason has its decision does Activate appear. The
  server decides again on promote; this drives the screen the decision is made on.
*/
test("a contradiction-only hold is cleared one reason at a time, then activated", async ({ page }, testInfo) => {
  const browserErrors: string[] = [];
  page.on("console", message => { if (message.type() === "error") browserErrors.push(message.text()); });
  page.on("pageerror", error => browserErrors.push(error.message));
  const first = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
  const second = "CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_91a2:claims=216:pairs=23220";
  const reasons = [first, second];
  await installSession(page);
  await mockWorkspace(page, true, candidateManifest, { reasons, modelForReview: true });

  // The review-clearance route's state, as the server would hold it for this exact digest.
  const decided = new Map<string, { note: string; clearedAt: string }>();
  const view = () => ({
    code: "OK", collectionId, manifestDigest: candidateManifest, securityBlocked: false, activationOpen: decided.size === reasons.length,
    verdictCode: decided.size === reasons.length ? "OPEN" : "WORLD_CANDIDATE_REVIEW_OPEN",
    remaining: reasons.filter(reason => !decided.has(reason)),
    reasons: reasons.map(reasonKey => ({
      reasonKey, reasonCode: reasonKey.split(":")[0], class: "reviewable",
      cleared: decided.has(reasonKey) ? { note: decided.get(reasonKey)!.note, actorUserId: "44444444-4444-4444-4444-444444444444", clearedAt: decided.get(reasonKey)!.clearedAt } : null,
    })),
  });
  await page.route(`**/api/collections/${collectionId}/review-clearance?**`, route => route.fulfill({ json: view() }));
  const posted: Array<Record<string, unknown>> = [];
  await page.route(`**/api/collections/${collectionId}/review-clearance`, async route => {
    const body = route.request().postDataJSON() as { reasonKey: string; note: string };
    posted.push(body);
    decided.set(body.reasonKey, { note: body.note, clearedAt: "2026-12-10T02:00:00.000Z" });
    await route.fulfill({ status: 201, json: { code: "CLEARANCE_RECORDED", ...view() } });
  });
  await page.route(`**/api/collections/${collectionId}/promote`, route =>
    route.fulfill({ json: { code: "WORLD_ACTIVE", world: {}, retrievalIndex: {}, reviewClearance: [] } }));

  await page.goto(`/workspace/review?collection=${collectionId}`);
  const panel = page.getByTestId("review-clearance");
  await expect(panel).toBeVisible();
  const split = page.getByTestId("review-activation-split");
  await expect(split).toContainText("On hold until each contradiction below has its own review decision.");
  await expect(split).toContainText("Not available until every reason below is reviewed.");
  await expect(page.getByTestId("review-clearance-summary")).toContainText("2 of 2 reasons still need your review");
  // Nothing activates while a reason is undecided, and the defect note is not shown: this hold can be lifted.
  await expect(page.getByRole("button", { name: "Activate reviewed candidate" })).toHaveCount(0);
  await expect(page.getByLabel("Human review record")).toHaveCount(0);
  await expect(page.getByTestId("review-required-activation-note")).toHaveCount(0);
  await expect(page.getByTestId("review-clearance-hold-note")).toBeVisible();

  // A decision needs its own words: the button stays disabled below 8 characters.
  const decide = panel.getByRole("button", { name: "Review and accept this reason" }).first();
  await panel.getByRole("textbox").first().fill("short");
  await expect(decide).toBeDisabled();
  await panel.getByRole("textbox").first().fill("Compared both pages; the table repeats the sentence.");
  await decide.click();
  await expect(page.getByTestId("review-clearance-summary")).toContainText("1 of 2 reasons still need your review");
  expect(posted).toEqual([{ manifestDigest: candidateManifest, reasonKey: first, note: "Compared both pages; the table repeats the sentence." }]);
  await expect(page.getByTestId("review-clearance-record")).toContainText("Compared both pages; the table repeats the sentence.");
  // One decision does not open a second reason.
  await expect(page.getByRole("button", { name: "Activate reviewed candidate" })).toHaveCount(0);

  await panel.getByRole("textbox").first().fill("The group is a repeated table; accepted.");
  await panel.getByRole("button", { name: "Review and accept this reason" }).click();
  await expect(page.getByTestId("review-clearance-summary")).toContainText("Every contradiction on this version has been reviewed.");
  expect(posted.map(item => item.reasonKey)).toEqual(reasons);
  await expect(page.getByTestId("review-clearance-record")).toHaveCount(2);
  await expect(page.getByTestId("review-clearance-hold-note")).toHaveCount(0);

  // Only now is Activate offered, and it is still a separate approval with its own record.
  await expect(page.getByLabel("Human review record")).toBeVisible();
  const response = await activateCandidateThroughUi(page, {
    collectionId, manifestDigest: candidateManifest, expectedCurrentManifest: activeManifest, expectedCurrentRevision: 2,
  }, "Reviewed both contradictions against their pages.");
  expect(response.status()).toBe(200);
  expect(browserErrors).toEqual([]);
  await testInfo.attach("contradiction-clearance", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});

test("surfaces immutable OCR operator-review receipts without offering an automatic retry", async ({
  page,
}, testInfo) => {
  const browserErrors: string[] = [];
  page.on("console", message => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  page.on("pageerror", error => browserErrors.push(error.message));
  await installSession(page);
  await mockWorkspace(page);
  await page.route("**/api/documents", route => route.fulfill({
    json: {
      documents: [{
        documentId: "doc-timeout",
        versionKey: "f".repeat(64),
        sanitizedKey: `immutable/pilot-test/pilot-test/doc-timeout/${"f".repeat(64)}/sanitized.pdf`,
        sanitizedSize: 1024,
        ocrJsonKey: null,
        ocrJsonSize: null,
        hasOcrJson: false,
        cdrReceiptKey: `immutable/pilot-test/pilot-test/doc-timeout/${"f".repeat(64)}/cdr-receipt.json`,
        ocrReviewKey: `immutable/pilot-test/pilot-test/doc-timeout/${"f".repeat(64)}/ocr-review.json`,
        processingState: "operator_review",
        ocrReviewReasonCode: "OCR_TIMEOUT_OR_NETWORK",
      }],
    },
  }));
  await page.goto("/workspace");

  await expect(page.getByText("This source needs review before reading can continue.", { exact: false })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("OCR_TIMEOUT_OR_NETWORK");
  await expect(page.locator("body")).not.toContainText("ocr-review.json");
  await expect(page.getByRole("button", { name: /retry/i })).toHaveCount(0);

  expect(browserErrors).toEqual([]);
  await testInfo.attach("ocr-operator-review", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});


test("pins correction, evidence, activation and browser history to the selected revision", async ({ page }, testInfo) => {
  await installSession(page); await mockWorkspace(page);
  const corrected = `sha256:${"c".repeat(64)}`;
  const reads: string[] = [];
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => {
    const digest = new URL(route.request().url()).searchParams.get("manifest")!;
    reads.push(digest);
    return route.fulfill({ json: { model: { ...worldModel,
      world: { ...worldModel.world, manifestDigest: digest },
      evidence: [{ ...worldModel.evidence[0], excerpt: digest === corrected ? "Corrected revision evidence." : "Original revision evidence." }],
    } } });
  });
  await page.route("**/api/v1/reviews", async route => {
    expect(route.request().postDataJSON().manifestDigest).toBe(candidateManifest);
    await route.fulfill({ json: { resultingManifestDigest: corrected } });
  });
  await page.goto(`/workspace/review?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
  await expect(page.getByText("Original revision evidence.", { exact: true }).first()).toBeVisible();
  await chooseReviewEvidence(page, /Original revision evidence/);
  await page.getByRole("button", { name: "Correct", exact: true }).click();
  await page.getByLabel("What should it say?").fill("Corrected selected-revision label");
  await page.getByLabel("What needs to change?").fill("This correction is bound to the source revision.");
  await page.getByRole("button", { name: "Correct and compile a new candidate" }).click();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(corrected)));
  await expect(page.getByText("Corrected revision evidence.", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Original revision evidence.", { exact: true })).toHaveCount(0);
  await page.getByLabel("Human review record").fill("Reviewed the corrected selected-revision evidence.");
  await page.route(`**/api/collections/${collectionId}/promote`, async route => {
    expect(route.request().postDataJSON()).toMatchObject({ manifestDigest: corrected, expectedCurrentManifest: activeManifest, expectedCurrentRevision: 2 });
    await route.fulfill({ status: 409, json: { code: "WORLD_COMPARE_AND_SWAP_CONFLICT" } });
  });
  await page.getByRole("button", { name: "Activate reviewed candidate" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Activate this candidate", exact: true }).click();
  await expect(page.getByText("Activation failed.", { exact: false })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(candidateManifest)));
  await expect(page.getByText("Original revision evidence.", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Human review record")).toHaveValue("");
  await page.goForward();
  await expect(page.getByText("Corrected revision evidence.", { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText("Corrected revision evidence.", { exact: true }).first()).toBeVisible();
  expect(reads).toContain(candidateManifest); expect(reads).toContain(corrected);
  // A reload selects nothing; the preview opens only for evidence the reviewer chose.
  await expect(page.getByRole("complementary", { name: "World selection inspector" }).locator("canvas")).toHaveCount(0);
  await chooseReviewEvidence(page, /Corrected revision evidence/);
  await expect(page.getByRole("complementary", { name: "World selection inspector" }).locator('[data-state="ready"] canvas')).toBeVisible();
  const inspector = page.getByRole("complementary", { name: "World selection inspector" });
  const sourceLabel = await inspector.locator('[data-state="ready"] canvas').locator("xpath=..").getAttribute("aria-label");
  expect(sourceLabel).toBeTruthy();
  const evidenceViewer = inspector.getByRole("group", { name: sourceLabel!, exact: true });
  await expect(evidenceViewer).toHaveAttribute("data-state", "ready");
  await expect(evidenceViewer.getByRole("img", { name: /, page \d+, evidence bounding box [\d.]+, [\d.]+, [\d.]+, [\d.]+$/ })).toBeVisible();
  await expect(evidenceViewer.locator("i")).toHaveAttribute("aria-hidden", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await testInfo.attach("selected-revision", { body: await page.screenshot({ path: testInfo.outputPath("selected-revision.png"), fullPage: true }), contentType: "image/png" });
});

test("refuses a model returned for a different selected revision", async ({ page }) => {
  await installSession(page); await mockWorkspace(page);
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => route.fulfill({ json: {
    model: { ...worldModel, world: { ...worldModel.world, manifestDigest: activeManifest } },
  } }));
  await page.goto(`/workspace/review?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
  await expect(page.getByText("Compiled candidate loaded.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Correct", exact: true })).toHaveCount(0);
  await expect(page.getByText("Total net sales increased.", { exact: true })).toHaveCount(0);
});

test("a hydrated acceptance refreshes the exact revision ledger before publishing", async ({ page }, testInfo) => {
  await installSession(page); await mockWorkspace(page);
  let recorded = false;
  await page.route("**/api/v1/reviews**", route => {
    if (route.request().method() === "POST") {
      recorded = true;
      return route.fulfill({ status: 201, json: { code: "RECORDED", recordedAt: "2026-09-30T00:00:00Z" } });
    }
    return route.fulfill({ json: { code: "OK", decisions: recorded ? [{ evidenceId: worldModel.evidence[0].id, manifestDigest: candidateManifest, recordedAt: "2026-09-30T00:00:00Z" }] : [], truncated: false } });
  });
  await page.goto(`/workspace/review?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
  await expect(page.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
  await chooseReviewEvidence(page, /Total net sales increased/);
  expect((await acceptEvidenceThroughUi(page, collectionId, candidateManifest)).status()).toBe(201);
  await expect(page.getByText("First review decision", { exact: false }).first()).toBeVisible();
  await page.route(`**/api/collections/${collectionId}/promote`, route => route.fulfill({ status: 409, json: { code: "ACTIVE_WORLD_CONFLICT" } }));
  expect((await activateCandidateThroughUi(page, { collectionId, manifestDigest: candidateManifest, expectedCurrentManifest: activeManifest, expectedCurrentRevision: 2 }, "Reviewed this exact source revision.")).status()).toBe(409);
  await expect(page.getByText("Activation failed.", { exact: false })).toBeVisible();
  await testInfo.attach("hydrated-review-ledger", { body: await page.screenshot({ path: testInfo.outputPath("hydrated-review-ledger.png"), fullPage: true }), contentType: "image/png" });
});

test("a late correction reply cannot replace a revision selected through Back", async ({ page }, testInfo) => {
  await installSession(page); await mockWorkspace(page);
  const corrected = `sha256:${"c".repeat(64)}`;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let submitted!: () => void;
  const posted = new Promise<void>(resolve => { submitted = resolve; });
  await page.route("**/api/v1/reviews", async route => {
    submitted(); await pending;
    await route.fulfill({ status: 201, json: { code: "RECORDED", resultingManifestDigest: corrected } });
  });
  await page.goto(`/workspace/review?collection=${collectionId}&manifest=${encodeURIComponent(activeManifest)}`);
  await expect(page.getByRole("button", { name: "Correct", exact: true })).toBeVisible();
  await page.evaluate(url => { history.pushState(null, "", url); dispatchEvent(new PopStateEvent("popstate")); }, `/workspace/review?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
  await expect(page.getByLabel("Human review record")).toBeVisible();
  await chooseReviewEvidence(page, /Total net sales increased/);
  await page.getByRole("button", { name: "Correct", exact: true }).click();
  await page.getByLabel("What should it say?").fill("A reviewed correction");
  await page.getByLabel("What needs to change?").fill("Correct the exact evidence-bound label.");
  await page.getByRole("button", { name: "Correct and compile a new candidate" }).click();
  await posted;
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(activeManifest)));
  release();
  await expect(page.getByText("previously selected revision", { exact: false })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(activeManifest)));
  await testInfo.attach("retained-history-selection", { body: await page.screenshot({ path: testInfo.outputPath("retained-history-selection.png"), fullPage: true }), contentType: "image/png" });
});


for (const refusal of ["wrong-revision", "network", "unauthorized", "valid"] as const) {
  test(`version comparison refuses ${refusal} without offering rollback`, async ({ page }) => {
    await installSession(page); await mockWorkspace(page);
    await page.route(`**/api/v1/world/${collectionId}?manifest=**`, async route => {
      const digest = new URL(route.request().url()).searchParams.get("manifest");
      if (digest !== candidateManifest) {
        if (refusal === "network") return route.abort("connectionfailed");
        if (refusal === "unauthorized") return route.fulfill({ status: 403, json: { code: "SOURCE_ACCESS_REVOKED" } });
        return route.fulfill({ json: { model: refusal === "valid" ? { ...worldModel, world: { ...worldModel.world, manifestDigest: activeManifest }, objects: worldModel.objects.map(object => ({ ...object, label: `${object.label} before correction` })) } : worldModel } });
      }
      return route.fulfill({ json: { model: { ...worldModel, history: [
        { version: "v1", manifestDigest: activeManifest, status: "superseded", activatedAt: { state: "read", value: "2026-09-01T00:00:00Z" }, activationCount: { state: "read", value: 1 } },
        { version: "v2", manifestDigest: candidateManifest, status: "candidate", activatedAt: { state: "not_yet", reason: "Not activated" }, activationCount: { state: "not_yet", reason: "Not activated" } },
      ] } } });
    });
    await page.goto(`/workspace/world?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    if (refusal === "valid") {
      await expect(page.getByText("Annual filing before correction", { exact: false })).toBeVisible();
      await expect(page.getByText("That version’s artifact could not be read", { exact: false })).toHaveCount(0);
      return;
    }
    await expect(page.getByText("That version’s artifact could not be read", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Roll back to this version", exact: true })).toHaveCount(0);
  });
}


test("late revision reads cannot overwrite a newer history selection", async ({ page }) => {
  await installSession(page); await mockWorkspace(page);
  const delayed = `sha256:${"c".repeat(64)}`;
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  let finished = false;
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => {
    const digest = new URL(route.request().url()).searchParams.get("manifest")!;
    return route.fulfill({ json: { model: { ...worldModel, world: { ...worldModel.world, manifestDigest: digest }, evidence: [{ ...worldModel.evidence[0], excerpt: digest === delayed ? "Late wrong revision." : "Current selected revision." }] } } });
  });
  await page.route(`**/api/collections/${collectionId}?manifest=${encodeURIComponent(delayed)}`, async route => {
    entered = true; await gate; await route.fallback(); finished = true;
  });
  await page.goto(`/workspace/review?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
  await expect(page.getByRole("button", { name: "Correct", exact: true })).toBeVisible();
  await page.evaluate(({ collectionId, delayed }) => {
    history.pushState(null, "", `/workspace/review?collection=${collectionId}&manifest=${encodeURIComponent(delayed)}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, { collectionId, delayed });
  await expect.poll(() => entered).toBe(true);
  await page.goBack();
  await expect(page.getByRole("button", { name: "Correct", exact: true })).toBeVisible();
  release!();
  await expect.poll(() => finished).toBe(true);
  await expect(page.getByText("Current selected revision.", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Late wrong revision.", { exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(candidateManifest)));
  await expect(page.getByRole("button", { name: "Correct", exact: true })).toBeVisible();
  const body = await page.locator("body").innerText();
  expect(body).not.toContain("Immutable collection verification failed");
});


test("an unversioned entry pins its first verified candidate across reload", async ({ page }) => {
  await installSession(page); await mockWorkspace(page);
  await page.goto(`/workspace/review?collection=${collectionId}`);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(candidateManifest)));
  await expect(page.getByRole("button", { name: "Correct", exact: true })).toBeVisible();
  // The preferred candidate advances, but this tab's inspected revision does not.
  await mockWorkspace(page, false, `sha256:${"c".repeat(64)}`);
  await page.reload();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(candidateManifest)));
  await expect(page.getByRole("button", { name: "Correct", exact: true })).toBeVisible();
});


/* Scoped local page.route fixtures: these validate browser rendering, not customer processing or ACL qualification. */
test("directory pagination retains selection and resets search across 22 paths", async ({ page }, testInfo) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await installSession(page); await mockWorkspace(page);
  const directory = [{ path: "Topics/object-doc.md", kind: "topic", sourceIds: ["doc-a"] },
    ...Array.from({ length: 20 }, (_, i) => ({ path: `Topics/paging-${String(i + 1).padStart(2, "0")}.md`, kind: "topic", sourceIds: ["doc-a"] }))];
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => {
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    return route.fulfill({ json: { model: { ...worldModel, directory } } });
  });
  await page.goto(`/workspace/world?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
  await page.getByRole("tab", { name: "Directory", exact: true }).click();
  const paging = page.getByRole("navigation", { name: "Directory pages", exact: true });
  await expect(page.getByRole("status").filter({ hasText: "22 matching paths" })).toContainText("Showing 1–20");
  await page.locator('[data-path="Topics/object-doc.md"] button').click();
  await paging.getByRole("button", { name: "Next", exact: true }).click();
  await expect(paging).toContainText("Page 2 of 2");
  await expect(page.getByRole("status").filter({ hasText: "22 matching paths" })).toContainText("Showing 21–22");
  await expect(page.getByText("Selected object: Annual filing (object-doc). Its directory path is outside this page or filter.", { exact: true })).toBeVisible();
  await expect(page.locator('[data-path="Topics/object-doc.md"]')).toHaveCount(0);
  await expect(page.locator('[data-path="Topics"][data-context="true"]')).toHaveCount(1);
  await expect(page.locator('[data-path="Topics/paging-20.md"]')).toBeVisible();
  await page.getByRole("searchbox", { name: "Filter directory paths or kinds" }).fill("paging-20");
  await expect(paging).toContainText("Page 1 of 1");
  await expect(page.getByRole("status").filter({ hasText: "1 matching path" })).toContainText("Showing 1–1");
  await expect(page.getByText("Selected object: Annual filing (object-doc). Its directory path is outside this page or filter.", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  await testInfo.attach("directory-paging-local-fixture", { body: await page.screenshot({ path: testInfo.outputPath("directory-paging-local-fixture.png"), fullPage: true }), contentType: "image/png" });
});

test("version comparison pages 51 changes and resets intersected filters", async ({ page }, testInfo) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await installSession(page); await mockWorkspace(page);
  const additions = Array.from({ length: 51 }, (_, i) => ({ ...worldModel.objects[0],
    id: `paging-object-${String(i + 1).padStart(2, "0")}`, stableKey: `paging-${i + 1}`, label: `Paging object ${String(i + 1).padStart(2, "0")}` }));
  const candidate = { ...worldModel, objects: [...worldModel.objects, ...additions], history: [
    { version: "v1", manifestDigest: activeManifest, status: "superseded", activatedAt: { state: "read", value: "2026-09-01T00:00:00Z" }, activationCount: { state: "read", value: 1 } },
    { version: "v2", manifestDigest: candidateManifest, status: "candidate", activatedAt: { state: "not_yet", reason: "Not activated" }, activationCount: { state: "not_yet", reason: "Not activated" } },
  ] };
  await page.route(`**/api/v1/world/${collectionId}?manifest=**`, route => {
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    const digest = new URL(route.request().url()).searchParams.get("manifest");
    return route.fulfill({ json: { model: digest === candidateManifest ? candidate : { ...worldModel, world: { ...worldModel.world, manifestDigest: activeManifest, status: "active" } } } });
  });
  await page.goto(`/workspace/world?collection=${collectionId}&manifest=${encodeURIComponent(candidateManifest)}`);
  await page.getByRole("tab", { name: "Versions", exact: true }).click();
  const paging = page.getByRole("navigation", { name: "Artifact change pages" });
  const rows = page.locator('section[data-diff-category="objects"] [data-diff-row="true"]');
  await expect(paging).toContainText("Page 1 of 2"); await expect(rows).toHaveCount(50);
  await expect(page.getByRole("status").filter({ hasText: "artifact changes" })).toContainText("Rows 1–50 of 51 matching changes");
  await paging.getByRole("button", { name: "Next changes", exact: true }).click();
  await expect(paging).toContainText("Page 2 of 2"); await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Paging object 51");
  await page.getByRole("combobox", { name: "Category", exact: true }).selectOption("objects");
  await page.getByRole("combobox", { name: "Change kind", exact: true }).selectOption("added");
  await page.getByRole("searchbox", { name: "Find a change", exact: true }).fill("Paging object 01");
  await expect(paging).toContainText("Page 1 of 1"); await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Paging object 01");
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(paging).toContainText("Page 1 of 2"); await expect(rows).toHaveCount(50);
  // Copy no longer prints the "not_yet" token (components/world-version-diff.tsx VersionComparisonEffects).
  await expect(page.getByText("Answer-cache effects: unknown.", { exact: false })).toBeVisible();
  expect(errors).toEqual([]);
  await testInfo.attach("version-paging-local-fixture", { body: await page.screenshot({ path: testInfo.outputPath("version-paging-local-fixture.png"), fullPage: true }), contentType: "image/png" });
});
