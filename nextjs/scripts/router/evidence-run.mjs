#!/usr/bin/env node
/**
 * Evidence runner for the page-router shadow (WO-RTR-FND-2). It exists so the shadow report (scripts/router/shadow-report.mjs)
 * can reach the ADR-012 review count (100 traced compiles) without waiting for organic traffic.
 *
 * DRY RUN BY DEFAULT. Without --execute it prints the plan and the exact steps and makes no network call, spawns nothing and
 * reads no secret (it reports only whether the two secret env names are set). Nobody has run --execute: this file was written
 * and its pure parts tested, not run against any deployment.
 *
 *   node scripts/router/evidence-run.mjs --synthetic 100                        # plan only
 *   node scripts/router/evidence-run.mjs --corpus-dir ./public-domain-pdfs --target-compiles 100
 *   node scripts/router/evidence-run.mjs --synthetic 100 --execute              # live: uploads, then compiles, one document each
 *
 * Environment (names only; values are never printed, logged or written to the receipt):
 *   TAVONEL_API_KEY         the operator's workspace API key (Bearer). The workspace must be in TAVONEL_ROUTER_SHADOW_COHORT,
 *                           or the compiles run but nothing is traced.
 *   TAVONEL_CONNECTION_ID   the workspace connection the source agent uploads through (a UUID created beforehand).
 *   TAVONEL_BASE_URL        default https://tavonel.com
 *
 * How it reaches the live path: the sanctioned source agent (public/developer/tavonel-source-agent.py) does quote, approval,
 * capability, PUT and confirm; then this script waits for each document to be read (ocr_ready) and POSTs
 * /api/v1/collections/compile with ONE document per call, so every document is one traced compile (run kind "invocation").
 *
 * COST BOUND. No new endpoint, no model, no GPU of its own: the only compute is what the product already runs for any upload
 * (the CDR worker and the existing OCR worker path). Synthetic PDFs carry a text layer, so their pages take the native route
 * and are never rasterised; a --corpus-dir PDF without one is rasterised by the existing worker like any customer file. The
 * bound is therefore in pages: the plan refuses to start above --max-pages-total (default 400) or --max-pages-per-doc (5), and
 * the receipt states the pages submitted. Per-page worker cost is NOT measured here (it is COST_UNMEASURED in the shadow too);
 * credits are bounded by the source agent's --approve-up-to-credits (default 0: nothing is approved unless you set --credits).
 *
 * STOP RULE (first that holds): the target number of compiles reached; the page budget spent; --stop-after-failures
 * consecutive failed compiles (default 5); any 402/403/429 answer (a plan, quota or rate refusal: never retried); the
 * wall-clock cap --max-minutes (default 120). A failed compile is recorded with its code and counted, and the run goes on until
 * a stop rule holds. Nothing loops through a rate-limit reset.
 *
 * BASE URL. TAVONEL_BASE_URL must be exactly https://tavonel.com or a loopback http origin (127.0.0.1 or localhost, any port);
 * anything else is refused before the plan is printed and before any request, so the Bearer key never leaves for another host.
 * Redirects are not followed. CORPUS PAGES. A corpus PDF's pages are read from the file; a file whose pages cannot be read (object
 * streams, encryption) is refused unless --corpus-page-cap N states its bound; the budget is checked before each file is submitted.
 *
 * Content: synthetic documents are generated here (a fixed seed, invented sentences); a --corpus-dir must hold public-domain or
 * founder-owned PDFs only. No customer data. Receipt: ids and codes only, no document content.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT = resolve(HERE, "../../public/developer/tavonel-source-agent.py");
const SOURCE_AGENT_PAGE_CEILING = 80;
const MAX_TARGET = 300;
/**
 * The only hosts the Bearer key may be sent to: https://tavonel.com exactly (default port, no userinfo, no path), or a loopback
 * origin over http for a local rehearsal. Matched against the RAW text, so numeric IP spellings (2130706433, 0x7f.1), upper-case
 * or look-alike hosts (tavonel.com.evil.example, tavonel.com@evil.example), userinfo, other ports on tavonel.com and any path or
 * query are refused. Returns the canonical origin, never the raw text.
 */
const BASE_URL = /^(https:\/\/tavonel\.com|http:\/\/(?:127\.0\.0\.1|localhost)(?::[1-9]\d{0,4})?)\/?$/;
export function validateBaseUrl(raw) {
  if (typeof raw !== "string" || !BASE_URL.test(raw)) return { ok: false, code: "BASE_URL_REFUSED" };
  try {
    const url = new URL(raw); // throws on a port above 65535
    return url.username || url.password ? { ok: false, code: "BASE_URL_REFUSED" } : { ok: true, origin: url.origin };
  } catch {
    return { ok: false, code: "BASE_URL_REFUSED" };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** One PDF 1.4 file with a text layer: `pages` pages, each with the given lines. Deterministic bytes. */
export function makeSyntheticPdf(pagesOfLines) {
  const escape = (line) => line.replace(/[\\()]/g, (c) => `\\${c}`);
  const objects = [];
  const add = (body) => objects.push(body) && objects.length;
  const catalog = add("<< /Type /Catalog /Pages 2 0 R >>");
  const pagesId = add(""); // filled below
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids = [];
  for (const lines of pagesOfLines) {
    const stream = `BT /F1 12 Tf 72 720 Td 16 TL ${lines.map((line) => `(${escape(line)}) Tj T*`).join(" ")} ET`;
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`));
  }
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const WORDS = ["ledger", "invoice", "schedule", "amendment", "renewal", "inspection", "tariff", "supplier", "warranty", "delivery", "quarter", "balance"];

/** Synthetic document i: 1-3 pages, content unique per index so intake dedupe never collapses two of them. */
export function syntheticDocument(index) {
  const pages = (index % 3) + 1;
  const lines = [];
  for (let p = 0; p < pages; p += 1) {
    lines.push([`Synthetic router evidence document ${index + 1} page ${p + 1}`,
      ...Array.from({ length: 6 }, (_, l) => `${WORDS[(index + p + l) % WORDS.length]} ${(index * 7919 + p * 104729 + l * 1299709) % 100000} reference ${index + 1}-${p + 1}-${l + 1}`)]);
  }
  return { name: `router-evidence-${String(index + 1).padStart(4, "0")}.pdf`, bytes: makeSyntheticPdf(lines), pages };
}

/**
 * Pages of a PDF read from its own bytes: the count of /Type /Page objects, or null when that cannot be trusted (object streams,
 * encryption, no page object found). Unknown is never guessed.
 */
export function estimatePdfPages(bytes) {
  const text = Buffer.from(bytes).toString("latin1");
  if (!text.startsWith("%PDF-") || /\/ObjStm|\/Encrypt/.test(text)) return null;
  const count = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) ?? []).length;
  return count >= 1 ? count : null;
}

/** Pure. The plan, or a refusal naming the bound it would break. Pages of a corpus file are unknown until read; they count as the per-doc ceiling. */
export function buildPlan({ synthetic, corpus, targetCompiles, maxPagesTotal, maxPagesPerDoc, corpusPageCap = null }) {
  if (!(Number.isInteger(targetCompiles) && targetCompiles >= 1 && targetCompiles <= MAX_TARGET)) return { ok: false, code: "TARGET_OUT_OF_RANGE" };
  if (!(maxPagesPerDoc >= 1 && maxPagesPerDoc <= SOURCE_AGENT_PAGE_CEILING)) return { ok: false, code: "PAGES_PER_DOC_OUT_OF_RANGE" };
  const documents = [
    ...Array.from({ length: synthetic }, (_, i) => ({ ...syntheticDocument(i), source: "synthetic" })),
    ...corpus.map((file) => ({ name: file.name, bytes: null, pages: file.pages ?? corpusPageCap, pagesKnown: file.pages != null, source: "corpus", path: file.path })),
  ].slice(0, targetCompiles);
  // A PDF whose pages cannot be read from the file is refused unless the operator states a per-file cap for it.
  const unknown = documents.find((d) => d.source === "corpus" && !(Number.isInteger(d.pages) && d.pages >= 1));
  if (unknown) return { ok: false, code: "CORPUS_PAGES_UNKNOWN", file: unknown.name };
  if (documents.length < targetCompiles) return { ok: false, code: "NOT_ENOUGH_DOCUMENTS", have: documents.length, need: targetCompiles };
  if (documents.some((d) => d.pages > maxPagesPerDoc)) return { ok: false, code: "DOCUMENT_ABOVE_PAGE_CEILING" };
  const pagesPlanned = documents.reduce((sum, d) => sum + d.pages, 0);
  if (pagesPlanned > maxPagesTotal) return { ok: false, code: "PAGE_BUDGET_EXCEEDED", pagesPlanned, maxPagesTotal };
  return { ok: true, documents, pagesPlanned };
}

/** Pure. Whether to stop, and why; evaluated before every compile. */
export function stopDecision(state, limits, nowMs) {
  if (state.compiled >= limits.targetCompiles) return "TARGET_REACHED";
  if (state.pagesSpent >= limits.maxPagesTotal) return "PAGE_BUDGET_SPENT";
  if (state.consecutiveFailures >= limits.stopAfterFailures) return "CONSECUTIVE_FAILURES";
  if (state.refusalStatus !== null) return `REFUSED_${state.refusalStatus}`;
  if (nowMs - state.startedAtMs >= limits.maxMinutes * 60_000) return "WALL_CLOCK_CAP";
  return null;
}

export function parseArgs(argv, env) {
  const value = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index < 0 || index === argv.length - 1 ? fallback : argv[index + 1];
  };
  const number = (flag, fallback) => Number(value(flag, fallback));
  return {
    execute: argv.includes("--execute"),
    synthetic: number("--synthetic", 0),
    corpusDir: value("--corpus-dir", null),
    targetCompiles: number("--target-compiles", number("--synthetic", 100) || 100),
    maxPagesTotal: number("--max-pages-total", 400),
    maxPagesPerDoc: number("--max-pages-per-doc", 5),
    stopAfterFailures: number("--stop-after-failures", 5),
    maxMinutes: number("--max-minutes", 120),
    credits: number("--credits", 0),
    workDir: value("--work-dir", join(process.env.TEMP ?? process.env.TMPDIR ?? ".", "router-evidence-run")),
    out: value("--out", null),
    baseUrlRaw: env.TAVONEL_BASE_URL || "https://tavonel.com",
    corpusPageCap: value("--corpus-page-cap", null) === null ? null : number("--corpus-page-cap", 0),
  };
}

const MAX_CORPUS_FILE_BYTES = 5 * 1024 * 1024;

function listCorpus(dir) {
  if (!dir) return [];
  return readdirSync(dir).filter((name) => /\.pdf$/i.test(name)).sort()
    .map((name) => ({ name, path: join(dir, name) })).filter((file) => statSync(file.path).isFile())
    // Above the intake ceiling the file is skipped here and so never counted toward the target.
    .filter((file) => statSync(file.path).size <= MAX_CORPUS_FILE_BYTES)
    .map((file) => ({ ...file, pages: estimatePdfPages(readFileSync(file.path)) }));
}

async function api(config, method, path, body) {
  // Checked again at the only place a request leaves, so no caller can reach another host with the key.
  if (!validateBaseUrl(config.baseUrl).ok) throw new Error("BASE_URL_REFUSED");
  const response = await fetch(`${config.baseUrl}${path}`, {
    method,
    redirect: "error", // a redirect to another origin would carry the Bearer key with it
    headers: { authorization: `Bearer ${process.env.TAVONEL_API_KEY}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90_000),
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, code: typeof json.code === "string" ? json.code : null, json };
}

async function execute(config, plan, env, now = () => Date.now()) {
  if (!env.TAVONEL_API_KEY) throw new Error("TAVONEL_API_KEY is not set");
  if (!UUID.test(env.TAVONEL_CONNECTION_ID ?? "")) throw new Error("TAVONEL_CONNECTION_ID is not a UUID");
  // A fresh directory per run: the source agent syncs the whole root, so nothing from an earlier run may sit in it.
  const inDir = join(config.workDir, `in-${now()}`);
  mkdirSync(inDir, { recursive: true });
  // The page budget is enforced before EACH submission, for corpus PDFs as for synthetic ones.
  let submitted = 0;
  for (const doc of plan.documents) {
    if (submitted + doc.pages > config.maxPagesTotal) throw new Error("PAGE_BUDGET_EXCEEDED before submitting " + doc.name);
    const bytes = doc.bytes ?? readFileSync(doc.path);
    writeFileSync(join(inDir, doc.name), bytes);
    submitted += doc.pages;
  }
  const before = new Set(((await api(config, "GET", "/api/v1/documents")).json.documents ?? []).map((d) => d.documentId));
  const agent = spawnSync("python3", [AGENT, "--root", inDir, "--connection-id", env.TAVONEL_CONNECTION_ID, "--state", join(config.workDir, "state.json"),
    "--base-url", config.baseUrl, "--approve-up-to-credits", String(config.credits), "--allow-unknown-page-count", "--max-cycles", "1"],
  { env: { ...process.env, TAVONEL_BASE_URL: config.baseUrl }, encoding: "utf8", timeout: 30 * 60_000 });
  if (agent.status !== 0) throw new Error(`source agent exited ${agent.status}`);

  const limits = { targetCompiles: config.targetCompiles, maxPagesTotal: config.maxPagesTotal, stopAfterFailures: config.stopAfterFailures, maxMinutes: config.maxMinutes };
  const state = { compiled: 0, pagesSpent: 0, consecutiveFailures: 0, refusalStatus: null, startedAtMs: now() };
  const results = [];
  let stop = null;
  const pending = new Set();
  for (const deadline = now() + 20 * 60_000; now() < deadline;) {
    const listed = (await api(config, "GET", "/api/v1/documents")).json.documents ?? [];
    const fresh = listed.filter((d) => !before.has(d.documentId));
    for (const d of fresh) if (d.processingState === "ocr_ready") pending.add(d.documentId);
    if (fresh.length >= plan.documents.length && fresh.every((d) => d.processingState !== "sanitized")) break;
    await new Promise((done) => setTimeout(done, 15_000));
  }
  for (const documentId of pending) {
    stop = stopDecision(state, limits, now());
    if (stop) break;
    const response = await api(config, "POST", "/api/v1/collections/compile", { documentIds: [documentId] });
    const ok = response.status === 200;
    state.compiled += ok ? 1 : 0;
    state.pagesSpent += plan.pagesPlanned / plan.documents.length; // the plan's average per document (a corpus file counts as the per-document ceiling)
    state.consecutiveFailures = ok ? 0 : state.consecutiveFailures + 1;
    if ([402, 403, 429].includes(response.status)) state.refusalStatus = response.status;
    results.push({ documentIdSha256: createHash("sha256").update(documentId).digest("hex").slice(0, 16), status: response.status, code: response.code });
  }
  stop ??= stopDecision(state, limits, now()) ?? "NO_MORE_READY_DOCUMENTS";
  return { stop, compiled: state.compiled, attempted: results.length, uploaded: plan.documents.length, readyDocuments: pending.size, results };
}

export async function main(argv, env = process.env) {
  const parsed = parseArgs(argv, env);
  // Before the plan, the dry-run output, any spawn or any request: the key may only ever go to an allowed origin. The raw text is never echoed.
  const base = validateBaseUrl(parsed.baseUrlRaw);
  if (!base.ok) {
    process.stderr.write(`REFUSED ${JSON.stringify({ ok: false, code: base.code })}\n`);
    return 2;
  }
  const config = { ...parsed, baseUrl: base.origin };
  const plan = buildPlan({ synthetic: config.synthetic, corpus: listCorpus(config.corpusDir), targetCompiles: config.targetCompiles,
    maxPagesTotal: config.maxPagesTotal, maxPagesPerDoc: config.maxPagesPerDoc, corpusPageCap: config.corpusPageCap });
  if (!plan.ok) {
    process.stderr.write(`REFUSED ${JSON.stringify(plan)}\n`);
    return 2;
  }
  const summary = { mode: config.execute ? "EXECUTE" : "DRY_RUN", baseUrl: config.baseUrl, documents: plan.documents.length,
    bySource: Object.fromEntries(["synthetic", "corpus"].map((s) => [s, plan.documents.filter((d) => d.source === s).length])),
    pagesPlannedUpperBound: plan.pagesPlanned, limits: { targetCompiles: config.targetCompiles, maxPagesTotal: config.maxPagesTotal,
      stopAfterFailures: config.stopAfterFailures, maxMinutes: config.maxMinutes, credits: config.credits },
    env: { TAVONEL_API_KEY: Boolean(env.TAVONEL_API_KEY), TAVONEL_CONNECTION_ID: Boolean(env.TAVONEL_CONNECTION_ID) },
    steps: ["write PDFs to the work dir", "python3 tavonel-source-agent.py (quote, approval, upload, confirm)", "wait for ocr_ready (20 min)",
      "POST /api/v1/collections/compile, one document per call, in order", "write the receipt (ids hashed, codes only)"] };
  if (!config.execute) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\nDRY RUN: nothing was uploaded or compiled. Add --execute to run it.\n`);
    return 0;
  }
  const result = await execute(config, plan, env);
  const receipt = { ...summary, result };
  if (config.out) writeFileSync(config.out, `${JSON.stringify(receipt, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ stop: result.stop, compiled: result.compiled, attempted: result.attempted }, null, 2)}\n`);
  return result.compiled > 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
