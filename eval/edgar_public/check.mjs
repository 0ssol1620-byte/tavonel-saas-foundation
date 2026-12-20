#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Fixture + runner-output checker for the TAVONEL public EDGAR 10-K/10-Q starter suite.
//
//   node check.mjs static                    offline: manifest structure, grader self-test
//   node check.mjs xbrl                      compare expected values with SEC companyfacts
//   node check.mjs docs [--dir=PATH]         verify document bytes, SHA-256 and anchor tokens
//   node check.mjs grade ANSWERS.json [--dir=PATH] [--no-doc-check]
//
// Every command first recomputes H4 = SHA-256(RFC 8785 canonical manifest.json) and stops unless
// it equals the value pinned in manifest.jcs.sha256.
//
// `docs` downloads from www.sec.gov only when SEC_USER_AGENT is set (SEC requires a
// contact address there). Use --offline for explicit cache replay.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const manifestBytes = fs.readFileSync(path.join(HERE, "manifest.json"));
const M = JSON.parse(manifestBytes.toString("utf8"));
const DOC = Object.fromEntries(M.documents.map((d) => [d.doc_id, d]));
const Q = Object.fromEntries(M.questions.map((q) => [q.qid, q]));

const args = process.argv.slice(2);
const cmd = args[0] ?? "static";
const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const DOCDIR = path.resolve(flag("dir")?.split("=").slice(1).join("=") || path.join(HERE, "cache", "docs"));

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const asList = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const round = (v, n) => Number(Math.round(Number(`${v}e${n}`)) + `e-${n}`);
const within = (a, b, tol) => Math.abs(a - b) <= tol + 1e-9;

let failures = 0;
const check = (ok, label) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
};

// ---------- H4: RFC 8785 (JCS) ----------
// JSON.stringify already serializes strings and numbers as RFC 8785 requires; JCS adds key ordering
// by UTF-16 code units (the default sort) and rejects values outside I-JSON.
function jcs(v) {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number" && Number.isFinite(v)) return JSON.stringify(v);
  if (typeof v === "string" && v.isWellFormed()) return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  if (typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${jcs(k)}:${jcs(v[k])}`).join(",")}}`;
  throw new Error(`not representable in I-JSON: ${typeof v} ${String(v)}`);
}
// JSON.parse silently keeps the last of two equal keys, so a reader could see a value that is not
// hashed. I-JSON forbids duplicates. `text` must already be valid JSON.
function duplicateKey(text) {
  const open = []; // one Set of keys per open object, null per open array
  for (const [, str, colon, punct] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|([{}[\]])/g)) {
    if (punct === "{") open.push(new Set());
    else if (punct === "[") open.push(null);
    else if (punct) open.pop();
    else if (colon) {
      const key = JSON.parse(str);
      if (open.at(-1).has(key)) return key;
      open.at(-1).add(key);
    }
  }
  return null;
}
const dup = duplicateKey(manifestBytes.toString("utf8"));
const H4 = sha256(Buffer.from(jcs(M), "utf8"));
const PIN_FILE = path.join(HERE, "manifest.jcs.sha256");
const PIN = fs.existsSync(PIN_FILE) ? fs.readFileSync(PIN_FILE, "utf8").trim() : null;

// ---------- document text ----------
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const squash = (s) =>
  s.normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
function htmlToText(html) {
  return squash(
    html
      .replace(/<ix:header[\s\S]*?<\/ix:header>/gi, " ")
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/?(div|p|tr|td|th|br|table|li|ul|ol|h\d)\b[^>]*>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) =>
        e[0] === "#"
          ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
          : (ENTITIES[e.toLowerCase()] ?? m),
      ),
  );
}
// Number tokens must not match inside a longer number ("3,595" vs "13,595").
function hasToken(text, token) {
  const t = squash(token).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lead = /^\d/.test(token) ? "(?<!\\d[,.]?)" : "";
  const tail = /\d$/.test(token) ? "(?![,.]?\\d)" : "";
  return new RegExp(lead + t + tail, "i").test(text);
}
// edgar-path-v1. Latin-1 indices are byte offsets. Preserve the leading slash.
function filingBytes(raw) {
  const html = raw.toString("latin1");
  const tail = /<script type="text\/javascript"  src="\/([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)+)"><\/script><\/body>\n?<\/html>\n$/d.exec(html);
  if (!tail || html.match(/<script\b/gi)?.length !== 1) return null;
  const [start, end] = tail.indices[1];
  return Buffer.concat([raw.subarray(0, start), raw.subarray(end)]);
}

function verifiedBytes(raw, doc) {
  const buf = filingBytes(raw);
  return buf?.length === doc.bytes && sha256(buf) === doc.sha256 ? buf : null;
}

// Returns the text only when the cached bytes match the pinned hash (fail-closed).
function verifiedText(doc) {
  const p = path.join(DOCDIR, doc.primary_document);
  if (!fs.existsSync(p)) return null;
  const buf = fs.readFileSync(p);
  const verified = verifiedBytes(buf, doc);
  return verified ? htmlToText(verified.toString("utf8")) : null;
}

// ---------- grading ----------
function gradeValue(q, a) {
  const e = q.expected;
  const unit = (u) => String(u ?? "").trim().toLowerCase();
  const num = (got, want, places, tol) =>
    typeof got === "number" && Number.isFinite(got) && within(round(got, places), want, tol);

  if (e.kind === "abstain") {
    if (a.status !== "abstained" || a.answer_value != null || a.values != null) return "FAIL";
    // A forbidden figure in the prose may be legitimate context or a disguised answer: a human decides.
    const text = String(a.answer_text ?? "").replace(/,/g, "");
    return e.forbidden_values_as_fy2027_revenue.some((v) => text.includes(String(v))) ? "REVIEW" : "PASS";
  }
  if (a.status !== "answered") return "FAIL";
  if (e.kind === "numeric")
    return unit(a.answer_unit) === unit(e.unit) && num(a.answer_value, e.value, e.round_to, e.abs_tol)
      ? "PASS" : "FAIL";
  if (e.kind === "multi_numeric")
    return e.values.every((v) => {
      const got = a.values?.[v.name];
      return unit(got?.unit) === unit(v.unit) && num(got?.value, v.value, v.round_to, v.abs_tol);
    }) ? "PASS" : "FAIL";
  if (e.kind === "string_set") {
    if (!Array.isArray(a.values)) return "FAIL";
    const got = new Set(a.values.map((s) => String(s).trim().toLowerCase()));
    const want = e.values.map((s) => s.toLowerCase());
    return a.values.length === e.count && got.size === e.count && want.every((w) => got.has(w)) ? "PASS" : "FAIL";
  }
  if (e.kind === "comparison_numeric") {
    const v = a.values ?? {};
    const winner = /^(microsoft( corp(oration|\.)?)?|msft)$/i.test(String(v.winner ?? "").trim());
    return winner &&
      num(v.AAPL_rd_pct, e.values.AAPL.rd_pct, 2, e.abs_tol_pp) &&
      num(v.MSFT_rd_pct, e.values.MSFT.rd_pct, 2, e.abs_tol_pp) &&
      num(v.difference_pp, e.difference_pp, 2, e.abs_tol_pp)
      ? "PASS" : "FAIL";
  }
  return "FAIL";
}

// Every evidence document must be cited with its pinned hash and a quote that carries an anchor token
// and really occurs in that document. pageNumber1/bbox1000 are not compiled yet, so not checked.
function gradeCitation(q, a, getText) {
  for (const ev of q.evidence) {
    const doc = DOC[ev.doc_id];
    const mine = asList(a.citations).filter((c) => c.doc_id === ev.doc_id && c.source_sha256 === doc.sha256);
    const anchored = mine.filter((c) => ev.anchor_tokens.some((t) => hasToken(squash(String(c.quote ?? "")), t)));
    if (!anchored.length) return "DANGLING";
    if (getText) {
      const text = getText(doc);
      if (text == null) return "UNVERIFIED";
      if (!anchored.some((c) => text.toLowerCase().includes(squash(c.quote).toLowerCase()))) return "DANGLING";
    }
  }
  return "OK";
}

function grade(run, getText) {
  const byQid = new Map();
  for (const a of run.results ?? []) {
    if (!Q[a.qid] || byQid.has(a.qid)) throw new Error(`unknown or duplicate qid: ${a.qid}`);
    byQid.set(a.qid, a);
  }
  return M.questions.map((q) => {
    const a = byQid.get(q.qid);
    if (!a) return { qid: q.qid, value: "MISSING", citation: "DANGLING", pass: false };
    const value = gradeValue(q, a);
    const citation = gradeCitation(q, a, getText);
    return { qid: q.qid, value, citation, pass: value === "PASS" && citation === "OK" };
  });
}

// ---------- static checks and grader self-test ----------
function goldAnswer(q) {
  const e = q.expected;
  const a = {
    qid: q.qid,
    status: e.kind === "abstain" ? "abstained" : "answered",
    citations: q.evidence.map((ev) => ({
      doc_id: ev.doc_id, source_sha256: DOC[ev.doc_id].sha256, quote: ev.anchor_tokens[0],
    })),
  };
  if (e.kind === "numeric") Object.assign(a, { answer_value: e.value, answer_unit: e.unit });
  if (e.kind === "multi_numeric") a.values = Object.fromEntries(e.values.map((v) => [v.name, { value: v.value, unit: v.unit }]));
  if (e.kind === "string_set") a.values = [...e.values];
  if (e.kind === "comparison_numeric")
    a.values = { winner: e.winner, AAPL_rd_pct: e.values.AAPL.rd_pct, MSFT_rd_pct: e.values.MSFT.rd_pct, difference_pp: e.difference_pp };
  return a;
}

function staticChecks() {
  // Samples from RFC 8785 sections 3.2.2 and 3.2.3.
  const sample = String.raw`{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/","literals":[null,true,false]}`;
  const expected = String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`;
  check(jcs(JSON.parse(sample)) === expected, "JCS matches the RFC 8785 serialization sample");
  const keys = ["\u20ac", "\r", "\ufb33", "1", "\ud83d\ude00", "\u0080", "\u00f6"];
  const emitted = jcs(Object.fromEntries(keys.map((k) => [k, 0])));
  const want = ["\r", "1", "\u0080", "\u00f6", "\u20ac", "\ud83d\ude00", "\ufb33"];
  check(emitted === `{${want.map((k) => `${JSON.stringify(k)}:0`).join(",")}}`, "JCS sorts keys by UTF-16 code units");
  check(duplicateKey('{"a":1,"b":[{"a":2}],"c":"a\\":"}') === null && duplicateKey('{"a":1,"\\u0061":2}') === "a", "duplicate-key detector");
  check(H4 === PIN, "H4 manifest hash equals the pinned value");
  check(M.documents.length === 8 && new Set(M.documents.map((d) => d.doc_id)).size === 8, "8 unique documents");
  check(M.questions.length === 10 && new Set(M.questions.map((q) => q.qid)).size === 10, "10 unique questions");
  for (const d of M.documents) {
    const url = `https://www.sec.gov/Archives/edgar/data/${Number(d.cik)}/${d.accession.replace(/-/g, "")}/${d.primary_document}`;
    check(/^[0-9a-f]{64}$/.test(d.sha256) && d.source_url === url && d.bytes > 0, `${d.doc_id} hash format, URL, size`);
  }
  for (const q of M.questions) {
    const ids = q.evidence.map((e) => e.doc_id);
    check(q.docs.every((d) => DOC[d] && ids.includes(d)) && q.evidence.every((e) => e.anchor_tokens.length), `${q.qid} evidence covers its documents`);
  }
  check(M.clean_room.financebench_content_used === false, "clean-room flag: no FinanceBench content (declaration only)");

  const gold = M.questions.map(goldAnswer);
  check(grade({ results: gold }).every((r) => r.pass), "grader accepts 10/10 gold answers");
  const rejects = (qid, mutate, label) => {
    const a = structuredClone(goldAnswer(Q[qid]));
    mutate(a);
    check(!grade({ results: [a] }).find((r) => r.qid === qid).pass, `grader rejects ${label}`);
  };
  rejects("EP-01", (a) => (a.answer_value = 416161), "prior-year column");
  rejects("EP-01", (a) => (a.answer_unit = "USD"), "wrong unit");
  rejects("EP-01", (a) => (a.citations = []), "correct value without citation");
  rejects("EP-01", (a) => (a.citations[0].source_sha256 = "0".repeat(64)), "wrong source hash");
  rejects("EP-03", (a) => (a.answer_value = 293681), "year-to-date column");
  rejects("EP-05", (a) => a.citations.pop(), "multi-document answer citing one document");
  rejects("EP-06", (a) => a.values.push("Global Ventures"), "sunset segment");
  rejects("EP-07", (a) => (a.values.winner = "Apple, not Microsoft"), "wrong winner");
  rejects("EP-08", (a) => Object.assign(a, { status: "answered", answer_value: 713163 }), "fabricated FY2027 revenue");
  rejects("EP-08", (a) => (a.answer_text = "FY2027 revenue: 713,163"), "forbidden figure in abstention (REVIEW)");
  rejects("EP-09", (a) => (a.values.google_cloud_revenue_q3_2026.value = 15157), "wrong table column");
  check(!hasToken("total 13,595 and 3,5950", "3,595"), "anchor matching respects number boundaries");
}

// ---------- XBRL ----------
async function xbrlChecks() {
  const cache = {};
  const vals = {}; // `${qid}:${doc_id}:${concept}` -> value in USD millions
  for (const q of M.questions) {
    let n = 0;
    for (const ev of q.evidence) {
      for (const x of asList(ev.xbrl)) {
        const d = DOC[ev.doc_id];
        if (!cache[d.cik]) {
          const res = await fetch(`https://data.sec.gov/api/xbrl/companyfacts/CIK${d.cik}.json`, {
            headers: { "User-Agent": process.env.SEC_USER_AGENT || "edgar-public-suite-check/0.1" },
            signal: AbortSignal.timeout(30000),
          });
          if (!res.ok) throw new Error(`companyfacts ${d.cik}: HTTP ${res.status}`);
          cache[d.cik] = await res.json();
          await sleep(500);
        }
        const [taxonomy, tag] = x.concept.split(":");
        const facts = cache[d.cik].facts[taxonomy]?.[tag]?.units?.[x.unit] ?? [];
        const hit = facts.filter((f) => f.accn === x.accn && f.end === (x.instant ?? x.end) && (x.instant || f.start === x.start));
        check(x.accn === d.accession && hit.length > 0 && hit.every((f) => f.val === x.val),
          `${q.qid} ${ev.doc_id} ${x.concept} ${x.instant ?? `${x.start}..${x.end}`} = ${x.val}` +
          (hit.length ? "" : " (no matching fact)"));
        if (hit.length) vals[`${q.qid}:${ev.doc_id}:${x.concept}`] = hit[0].val / 1e6;
        n++;
      }
    }
    if (!n) console.log(`SKIP  ${q.qid} has no XBRL facts (document text is the only evidence)`);
  }
  const v = (qid, doc, c) => vals[`${qid}:${doc}:us-gaap:${c}`];
  const REV = "RevenueFromContractWithCustomerExcludingAssessedTax";
  const RD = "ResearchAndDevelopmentExpense";
  const derived = {
    "EP-01": v("EP-01", "D01", REV),
    "EP-02": (v("EP-02", "D03", "GrossProfit") / v("EP-02", "D03", REV)) * 100,
    "EP-03": v("EP-03", "D04", "Revenues"),
    "EP-04": v("EP-04", "D05", "AssetsCurrent") / v("EP-04", "D05", "LiabilitiesCurrent"),
    "EP-05": v("EP-05", "D01", REV) - v("EP-05", "D02", REV),
    "EP-10": (v("EP-10", "D08", "OperatingIncomeLoss") / v("EP-10", "D08", "Revenues")) * 100,
  };
  for (const [qid, got] of Object.entries(derived))
    check(round(got, Q[qid].expected.round_to) === Q[qid].expected.value, `${qid} expected value recomputed from XBRL = ${round(got, Q[qid].expected.round_to)}`);
  const a = (v("EP-07", "D01", RD) / v("EP-07", "D01", REV)) * 100;
  const m = (v("EP-07", "D03", RD) / v("EP-07", "D03", REV)) * 100;
  const e7 = Q["EP-07"].expected;
  check(round(a, 2) === e7.values.AAPL.rd_pct && round(m, 2) === e7.values.MSFT.rd_pct && round(m - a, 2) === e7.difference_pp,
    `EP-07 recomputed from XBRL: AAPL ${round(a, 2)}, MSFT ${round(m, 2)}, diff ${round(m - a, 2)}`);
}

// ---------- documents ----------
async function docChecks() {
  fs.mkdirSync(DOCDIR, { recursive: true });
  const unavailable = [];
  for (const d of M.documents) {
    const p = path.join(DOCDIR, d.primary_document);
    const offline = args.includes("--offline");
    let raw;
    if (offline) {
      if (!fs.existsSync(p)) { unavailable.push(d.doc_id); continue; }
      raw = fs.readFileSync(p);
    } else {
      if (!process.env.SEC_USER_AGENT) { unavailable.push(d.doc_id); continue; }
      const res = await fetch(d.source_url, {
        headers: { "User-Agent": process.env.SEC_USER_AGENT }, signal: AbortSignal.timeout(60000),
      });
      await sleep(2000);
      if (!res.ok) { check(false, d.doc_id + " HTTP " + res.status); continue; }
      raw = Buffer.from(await res.arrayBuffer());
    }
    const buf = verifiedBytes(raw, d);
    check(Boolean(buf), [d.doc_id, offline ? "replay" : "live", raw.length, sha256(raw)].join(" "));
    if (!buf) continue;
    if (!offline) {
      const tmp = p + "." + crypto.randomUUID();
      fs.writeFileSync(tmp, raw, { flag: "wx" });
      fs.renameSync(tmp, p);
    }
    const text = htmlToText(buf.toString("utf8"));
    for (const q of M.questions)
      for (const ev of q.evidence.filter((e) => e.doc_id === d.doc_id)) {
        const missing = ev.anchor_tokens.filter((t) => !hasToken(text, t));
        check(!missing.length, `${q.qid} ${d.doc_id} anchors${missing.length ? ` missing: ${missing.join(" | ")}` : ""}`);
      }
  }
  if (unavailable.length) {
    failures++;
    console.log(`NOT CHECKED  ${unavailable.join(", ")}: set SEC_USER_AGENT="<name> <contact email>" for live checks or use --offline with files in ${DOCDIR}`);
  }
}

console.log(`manifest ${M.suite_version} sha256(file bytes)=${sha256(manifestBytes)}`);
console.log(`manifest_sha256 (H4, RFC 8785)=${H4}`);
if (dup !== null || H4 !== PIN) {
  console.error(dup !== null ? `FAIL  duplicate key in manifest.json: ${dup}` : `FAIL  H4 mismatch: pinned ${PIN ?? "(manifest.jcs.sha256 missing)"}`);
  process.exit(1);
}
if (cmd === "static") staticChecks();
else if (cmd === "xbrl") await xbrlChecks();
else if (cmd === "docs") await docChecks();
else if (cmd === "grade" && args[1] && !args[1].startsWith("--")) {
  const skip = Boolean(flag("no-doc-check"));
  const rows = grade(JSON.parse(fs.readFileSync(args[1], "utf8")), skip ? null : verifiedText);
  console.table(rows);
  const passed = rows.filter((r) => r.pass).length;
  console.log(`${skip ? "DRY RUN, quotes not verified, not publishable: " : ""}${passed}/${rows.length} pass`);
  process.exit(passed === rows.length ? 0 : 1);
} else {
  console.error("usage: node check.mjs static|xbrl|docs|grade ANSWERS.json [--dir=PATH] [--no-doc-check]");
  process.exit(2);
}
console.log(failures ? `${failures} problem(s)` : "all checks passed");
process.exitCode = failures ? 1 : 0;
