#!/usr/bin/env node
/*
  Retrieval health, for the failure this repository shipped for a month without noticing.

  What went wrong (deliverables/tavonel-gold-qa-benchmark-2026-12-12.md §3): the production
  retrieval runtime had no model registry configured, so no embedder or reranker adapter existed;
  every /ask answered from lexical + structure only and said so in `degradations`. Nothing checked
  that, so "explains lexical + dense + structure -> RRF -> rerank" stayed on the marketing page
  while the service ran on a third of it.

  This script is the missing check, in two layers:

    gateway   the model endpoint itself answers, returns the promised dimension, normalizes when
              asked, and orders a known pair correctly. Run it anywhere with the retrieval env.
    live      (--live with TAVONEL_E2E_API_KEY and --collection) a real /ask through the deployed
              API reports routeClass "full_model" and an empty degradations list -- the exact
              claim the marketing copy makes, checked against the thing that serves it.

  Exit code 0 means every requested check passed. Anything else is a failure, printed as JSON so a
  cron alert can carry the reason instead of a stack trace.
*/

const TIMEOUT_MS = 20_000;

function fail(code, detail) {
  console.log(JSON.stringify({ ok: false, code, detail }, null, 2));
  process.exit(1);
}

function argValue(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function host(name) {
  try {
    return new URL(name).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const embedderUrl = (process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL ?? "").trim().replace(/\/$/, "");
const rerankerUrl = (process.env.TAVONEL_RETRIEVAL_RERANKER_URL ?? "").trim().replace(/\/$/, "");
const apiKey = (process.env.TAVONEL_RETRIEVAL_API_KEY ?? process.env.TAVONEL_RUNPOD_API_KEY ?? "").trim();
const allowedHosts = (process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((entry) => entry.trim().toLowerCase())
  .filter((entry) => entry.length > 0);

if (!embedderUrl || !rerankerUrl || !apiKey) {
  fail("RETRIEVAL_ENV_INCOMPLETE", "TAVONEL_RETRIEVAL_EMBEDDER_URL, _RERANKER_URL and _API_KEY are all required");
}

// The same allowlist the runtime applies: a health check that talks to a host the runtime would
// refuse proves nothing about the runtime.
const allowed = (url) => {
  const name = host(url);
  if (!name) return false;
  if (name === "localhost" || name === "127.0.0.1") return true;
  if (allowedHosts.length === 0) return name === "api.runpod.ai" || name.endsWith(".api.runpod.ai");
  return allowedHosts.some((entry) => (entry.startsWith(".") ? name.endsWith(entry) : name === entry));
};

for (const [label, url] of [["embedder", embedderUrl], ["reranker", rerankerUrl]]) {
  if (!allowed(url)) fail("RETRIEVAL_HOST_NOT_ALLOWED", `${label} URL host is not on TAVONEL_RETRIEVAL_ALLOWED_HOSTS`);
}

const headers = { "content-type": "application/json", authorization: `Bearer ${apiKey}` };

async function post(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* reported below */
  }
  return { status: response.status, parsed, text };
}

const report = { ok: true, checkedAt: new Date().toISOString(), checks: {} };

// --- embedder -------------------------------------------------------------------------------
// Two texts, because one vector cannot show that the response is aligned with its inputs, and a
// short answer is the failure that would silently misalign every unit with a vector.
try {
  const result = await post(`${embedderUrl}/embed`, {
    inputs: [
      "The full-service interval for the FP-200 feedwater pump is 2,000 operating hours.",
      "Consolidated revenue grew 22 percent year over year.",
    ],
    normalize: true,
  });
  if (result.status !== 200 || !result.parsed) fail("EMBED_GATEWAY_FAILED", `HTTP ${result.status}: ${result.text.slice(0, 200)}`);
  const payload = result.parsed;
  const vectors = Array.isArray(payload.vectors) ? payload.vectors : Array.isArray(payload) ? payload : null;
  if (!vectors) fail("EMBED_SHAPE_INVALID", "the embed endpoint returned neither {vectors: []} nor TEI's bare array");
  if (vectors.length !== 2) fail("EMBED_COUNT_MISMATCH", `asked for 2 texts, got ${vectors.length} vectors`);
  const dimension = Array.isArray(vectors[0]) ? vectors[0].length : 0;
  if (dimension === 0) fail("EMBED_DIMENSION_INVALID", "the first vector is empty");
  const norm = Math.sqrt(vectors[0].reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.01) {
    fail("EMBED_NOT_NORMALIZED", `the first vector's L2 norm is ${norm}; the profile declares normalize: true`);
  }
  report.checks.embed = { ok: true, dimension, norm: Number(norm.toFixed(6)), model: payload.model ?? null };
} catch (error) {
  fail("EMBED_REQUEST_FAILED", error instanceof Error ? error.message : String(error));
}

// --- reranker -------------------------------------------------------------------------------
// A known pair: the first text answers the query, the second does not. A reranker that returns
// every candidate scored but in the wrong order is as broken as one that fails, and only an
// ordered check can tell.
try {
  const texts = [
    "The full-service interval for FP-200 is 2,000 operating hours.",
    "Revenue grew 22 percent year over year.",
  ];
  const result = await post(`${rerankerUrl}/rerank`, {
    query: "What is the full-service interval for the FP-200 feedwater pump?",
    texts,
  });
  if (result.status !== 200 || !result.parsed) fail("RERANK_GATEWAY_FAILED", `HTTP ${result.status}: ${result.text.slice(0, 200)}`);
  const payload = result.parsed;
  const scores = Array.isArray(payload.scores) ? payload.scores : Array.isArray(payload) ? payload : null;
  if (!scores) fail("RERANK_SHAPE_INVALID", "the rerank endpoint returned neither {scores: []} nor TEI's bare array");
  if (scores.length !== texts.length) fail("RERANK_INCOMPLETE", `asked for ${texts.length} candidates, got ${scores.length} scores`);
  const normalized = scores.map((entry) => ({
    index: typeof entry.index === "number" ? entry.index : entry.id,
    score: entry.score,
  }));
  const best = normalized.reduce((left, right) => (right.score > left.score ? right : left));
  if (best.index !== 0) fail("RERANK_ORDER_WRONG", `the relevant candidate ranked ${best.index + 1}, not first`);
  report.checks.rerank = { ok: true, scores: normalized, model: payload.model ?? null };
} catch (error) {
  fail("RERANK_REQUEST_FAILED", error instanceof Error ? error.message : String(error));
}

// --- live /ask ------------------------------------------------------------------------------
if (process.argv.includes("--live")) {
  const origin = (argValue("--origin", process.env.TAVONEL_PUBLIC_ORIGIN ?? "https://tavonel.com") ?? "").replace(/\/$/, "");
  const collection = argValue("--collection");
  const liveKey = (process.env.TAVONEL_E2E_API_KEY ?? "").trim();
  if (!collection) fail("LIVE_COLLECTION_REQUIRED", "--live needs --collection collection-<32 hex>");
  if (!liveKey) fail("LIVE_KEY_REQUIRED", "--live needs TAVONEL_E2E_API_KEY");
  try {
    const response = await fetch(`${origin}/api/v1/collections/${collection}/ask`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${liveKey}` },
      body: JSON.stringify({ question: argValue("--question", "What does the document say about revenue?") }),
      signal: AbortSignal.timeout(60_000),
    });
    const payload = await response.json().catch(() => null);
    if (response.status !== 200 || !payload) fail("LIVE_ASK_FAILED", `HTTP ${response.status}`);
    const retrieval = payload.retrieval ?? {};
    const degradations = Array.isArray(retrieval.degradations) ? retrieval.degradations : null;
    if (degradations === null) fail("LIVE_ROUTE_UNVERIFIABLE", "the answer carried no retrieval.degradations to read");
    if (retrieval.routeClass !== "full_model") {
      fail("LIVE_ROUTE_DEGRADED", `routeClass is ${String(retrieval.routeClass)}, degradations ${JSON.stringify(degradations)}`);
    }
    if (degradations.length > 0) fail("LIVE_ROUTE_DEGRADED", `degradations ${JSON.stringify(degradations)}`);
    report.checks.liveAsk = {
      ok: true,
      collectionId: collection,
      routeClass: retrieval.routeClass,
      degradations,
      retrievalPath: payload.retrievalPath ?? null,
      answerMode: payload.answerMode ?? null,
    };
  } catch (error) {
    fail("LIVE_ASK_REQUEST_FAILED", error instanceof Error ? error.message : String(error));
  }
}

console.log(JSON.stringify(report, null, 2));
