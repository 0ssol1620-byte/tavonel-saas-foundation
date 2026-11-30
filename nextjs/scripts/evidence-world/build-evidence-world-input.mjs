/**
 * Evidence World input builder (WO-EVIDENCE-WORLD). Deterministic, read-only on the Core repository.
 *
 * Reads ONLY the paths on scripts/evidence-world/allowlist.json from a Core git ref (`git show <ref>:<path>`, never the working tree),
 * checks each blob against its pinned sha256, and produces:
 *   - three HTML renderings with stable filenames (the lead prints them to PDF with the existing chromium-print-letter-v1 profile),
 *   - evidence-world-corpus.json in the WorldCorpus shape the home/World renderers already draw (nodes/edges/sources),
 *   - manifest.json (every source with sha256, every rendering with sha256 and a page estimate, the audit of numbers).
 *
 * Dry run by default: nothing is written without --write. A path that is not on the allowlist is refused, and so is an allowlist that
 * names a path the deny rules forbid. No timestamps, sorted keys, so the same Core commit gives the same bytes.
 *
 *   node scripts/evidence-world/build-evidence-world-input.mjs [--core-repo DIR] [--ref REF] [--out DIR] [--write] [--path P ...]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ALLOWED_DECISIONS = Object.freeze(["YES", "PROJ", "REF"]);

/* Deny rules outrank the allowlist: a bad edit of allowlist.json cannot open a NO/HOLD source. */
export const DENY = Object.freeze([
  /(^|\/)\.\.(\/|$)/, /^\//, /\\/, /^[A-Za-z]:/,
  /^docs\/ip\//, /^docs\/north-star\//, /^docs\/audit\//, /^docs\/adr\//, /^docs\/akmp\//, /^docs\/architecture\//, /^docs\/research\//, /^docs\/compliance\//,
  /^research\//, /^benchmark\//, /^infra\//, /^assets\//, /^packages\/router\//, /^packages\/parallel-runtime\//,
  /router[-_ ]?outcome|route[-_ ]?feature|cost[-_ ]?matrix|(^|[/_-])rod([/_.-]|$)|threshold|prompt/i,
  /model_registry|models\.yaml|complementarity|oracle|rescue/i,
  /blind-quality-detection|measured-model-evaluation-snapshot|product-core-semantic-qualification|FOLYNTA_PUBLIC_CLAIMS|CLAIM_REGISTER|RESEARCH_EXPERIMENT_REGISTRY/,
  /DISCLOSURE_REGISTRY|TECHNOLOGY_INTAKE|FTO/,
]);

export class AllowlistRefusal extends Error {
  constructor(message) { super(message); this.name = "AllowlistRefusal"; }
}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Validates the allowlist file itself: every entry pinned, decision allowed, no deny rule matches. */
export function validateAllowlist(list) {
  if (list?.schema !== "tavonel.evidence-world-allowlist.v1" || !Array.isArray(list.sources)) throw new AllowlistRefusal("allowlist: bad schema");
  const seen = new Set();
  for (const s of list.sources) {
    if (!/^[0-9a-f]{64}$/.test(s.sha256 ?? "")) throw new AllowlistRefusal(`allowlist: ${s.path} has no pinned sha256`);
    if (!ALLOWED_DECISIONS.includes(s.decision)) throw new AllowlistRefusal(`allowlist: ${s.path} decision ${s.decision} is not publishable`);
    const hit = DENY.find((re) => re.test(s.path));
    if (hit) throw new AllowlistRefusal(`allowlist: ${s.path} matches deny rule ${hit}`);
    if (seen.has(s.path)) throw new AllowlistRefusal(`allowlist: duplicate ${s.path}`);
    seen.add(s.path);
  }
  return list;
}

/** The one gate every read goes through. Refuses anything not named exactly on the allowlist. */
export function assertAllowed(list, path) {
  const hit = DENY.find((re) => re.test(path));
  if (hit) throw new AllowlistRefusal(`refused ${path}: matches deny rule ${hit}`);
  const entry = list.sources.find((s) => s.path === path);
  if (!entry) throw new AllowlistRefusal(`refused ${path}: not on the allowlist`);
  return entry;
}

export function readCoreBlob(repo, ref, path) {
  return execFileSync("git", ["-C", repo, "show", `${ref}:${path}`], { maxBuffer: 1 << 28 });
}

/** Reads an allowlisted path and verifies its pinned hash. */
export function readAllowed(list, repo, ref, path) {
  const entry = assertAllowed(list, path);
  const buf = readCoreBlob(repo, ref, path);
  const actual = sha256(buf);
  if (actual !== entry.sha256) throw new AllowlistRefusal(`hash mismatch ${path}: pinned ${entry.sha256}, read ${actual}`);
  return { entry, buf };
}

/* ---------- minimal markdown -> HTML (headings, paragraphs, fences, tables, bullets, bold/italic/code) ---------- */
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
export function mdToHtml(md) {
  const out = []; const lines = md.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("```")) { const buf = []; for (i++; i < lines.length && !lines[i].startsWith("```"); i++) buf.push(lines[i]); out.push(`<pre>${esc(buf.join("\n"))}</pre>`); continue; }
    const h = /^(#{1,3}) (.*)$/.exec(l);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    if (l.startsWith("|")) {
      const rows = []; for (; i < lines.length && lines[i].startsWith("|"); i++) rows.push(lines[i]); i--;
      const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const body = rows.filter((r) => !/^\|[\s:|-]+\|$/.test(r)).map(cells);
      out.push("<table>" + body.map((r, k) => `<tr>${r.map((c) => `<${k ? "td" : "th"}>${inline(c)}</${k ? "td" : "th"}>`).join("")}</tr>`).join("") + "</table>");
      continue;
    }
    if (/^- /.test(l)) { const items = []; for (; i < lines.length && /^- /.test(lines[i]); i++) items.push(lines[i].slice(2)); i--; out.push("<ul>" + items.map((x) => `<li>${inline(x)}</li>`).join("") + "</ul>"); continue; }
    if (l.trim() === "" || /^-{3,}$/.test(l.trim())) continue;
    const para = [l]; while (i + 1 < lines.length && lines[i + 1].trim() !== "" && !/^(#|\||```|- )/.test(lines[i + 1])) para.push(lines[++i]);
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("\n");
}

const CSS = "@page{size:Letter;margin:.45in}body{font:11pt/1.4 Georgia,serif;color:#111}h1{font-size:20pt}h2{font-size:14pt;margin-top:1.2em;break-after:avoid}h3{font-size:12pt}table{border-collapse:collapse;width:100%;margin:.5em 0;font-size:10pt}th,td{border:1px solid #888;padding:2px 6px;text-align:left}pre{font:9.5pt/1.3 Consolas,monospace;background:#f3f3f3;padding:6px;white-space:pre-wrap}code{font:9.5pt Consolas,monospace}.rcpt{break-inside:avoid-page}";
const page = (title, body) => `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${CSS}</style></head><body>\n${body}\n</body></html>\n`;

/* ---------- projections ---------- */
export function projectResults(md, keep, dropped) {
  const parts = md.replace(/\r\n/g, "\n").split(/\n(?=## )/);
  const kept = [parts[0]]; const report = [];
  for (const p of parts.slice(1)) {
    const n = Number(/^## (\d+)\./.exec(p)?.[1]);
    if (keep.includes(n)) kept.push(p); else report.push({ section: n, heading: p.split("\n")[0].slice(3), reason: dropped[String(n)] ?? "not in keep_sections" });
  }
  return { md: kept.join("\n"), dropped: report };
}

export function projectClaims(pack, statuses) {
  return pack.claims.filter((c) => statuses.includes(c.status)).map((c) => ({
    id: c.id, status: c.status, headline_en: c.headline_en, must_say_en: c.must_say_en ?? null, numbers: c.numbers ?? null,
    conditions: c.conditions ?? null, evidence: [].concat(c.evidence), evidence_sha256: [].concat(c.evidence_sha256),
  }));
}

export function flatten(value, prefix = "", rows = []) {
  if (Array.isArray(value)) value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, rows));
  else if (value && typeof value === "object") for (const k of Object.keys(value).sort()) flatten(value[k], prefix ? `${prefix}.${k}` : k, rows);
  else rows.push([prefix, String(value)]);
  return rows;
}
const kvTable = (rows) => "<table><tr><th>key</th><th>value</th></tr>" + rows.map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td>${esc(v)}</td></tr>`).join("") + "</table>";

/* Every metric names the claim and the path of its numerator and denominator: no number is typed in here. */
export const METRICS = Object.freeze([
  { id: "completion", claim: "completion-rate", label: "Documents that produced output", num: "resolved", den: "planned", unit: "documents" },
  { id: "recovery", claim: "recovery-rate", label: "Failed documents recovered", num: "recovered", den: "needed_recovery", unit: "documents that needed recovery" },
  { id: "olmocr-checks", claim: "benchmark-accuracy", label: "olmOCR-Bench checks passed", num: "checks_passed", den: "checks_total", unit: "checks" },
]);
const pick = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);

export function buildCorpus(pack, receipts, evaluators) {
  const claims = projectClaims(pack, ["approved", "conditional"]);
  const sources = {}; const nodes = []; const edges = [];
  const node = (id, label, kind, domain, source, note, status) => nodes.push({ id, label, kind, domain, source, note, status });
  const edge = (a, b, relation) => edges.push({ a, b, relation });
  const rid = (p) => `rcpt-${receipts.get(p).sha256.slice(0, 8)}`;
  for (const [p, r] of [...receipts].sort(([a], [b]) => (a < b ? -1 : 1))) {
    sources[rid(p)] = [p.split("/").pop(), "2026-08", `/evidence-world/receipts/${r.sha256.slice(0, 12)}`, r.entry.decision === "REF" ? "Source file (hash only)" : r.entry.decision === "PROJ" ? "Receipt (numbers only)" : "Receipt"];
    node(rid(p), p.split("/").pop(), "Source", "receipts", rid(p), `sha256 ${r.sha256}`, { REF: "hash_only", PROJ: "numbers_only" }[r.entry.decision] ?? "published");
  }
  node("campaign-folynta", "Public benchmark campaign (internal name FOLYNTA)", "Entity", "campaign", "", "Five thousand one hundred thirty-two documents across three public benchmarks.", "published");
  for (const [b, n] of Object.entries(claims.find((c) => c.id === "corpus-scale").numbers.per_benchmark)) {
    node(`corpus-${b}`, `${b} (${n.toLocaleString("en-US")} documents)`, "Entity", "corpus", "", `${n} documents`, "published");
    edge(`corpus-${b}`, "campaign-folynta", "part_of");
  }
  for (const e of evaluators) { node(`evaluator-${e.bench}`, `${e.name} evaluator @ ${e.rev}`, "Entity", "evaluator", "", `revision ${e.rev}`, "published"); edge(`evaluator-${e.bench}`, `corpus-${e.bench}`, "pinned_to"); }
  node("model-mineru-3-4-4", "MinerU 3.4.4 (VLM engine), inside the recovery runtime", "Entity", "model", "", "extraction model under test; the runtime is what the campaign is about", "published");
  edge("model-mineru-3-4-4", "campaign-folynta", "pinned_to");
  for (const c of claims) {
    node(`claim-${c.id}`, c.headline_en, "Claim", c.status, "", c.must_say_en ?? (c.conditions ? c.conditions.join(" ") : ""), c.status);
    c.evidence.forEach((p) => receipts.has(p) && edge(`claim-${c.id}`, rid(p), "supported_by"));
    edge(`claim-${c.id}`, "campaign-folynta", "measured_over");
  }
  for (const m of METRICS) {
    const c = claims.find((x) => x.id === m.claim); const n = pick(c.numbers, m.num), d = pick(c.numbers, m.den);
    if (n == null || d == null) throw new Error(`metric ${m.id}: path not in claim ${m.claim}`);
    node(`metric-${m.id}`, `${m.label}: ${n.toLocaleString("en-US")} of ${d.toLocaleString("en-US")} ${m.unit}`, "Concept", "metric", "", `denominator: ${d} ${m.unit}`, "published");
    edge(`claim-${m.claim}`, `metric-${m.id}`, "reports");
  }
  for (const row of claims.find((c) => c.id === "accuracy-by-document-type").numbers) {
    const id = `metric-type-${row.label_en.toLowerCase().replace(/[^a-z]+/g, "-").replace(/^-|-$/g, "")}`;
    node(id, `${row.label_en}: ${row.checks_passed} of ${row.checks_total} checks passed (${row.accuracy_percent}%)`, "Concept", "metric", "", `denominator: ${row.checks_total} olmOCR-Bench checks in this document type`, "published");
    edge("claim-accuracy-by-document-type", id, "reports"); edge(id, "corpus-olmocr-bench", "measured_over");
  }
  const lb = claims.find((c) => c.id === "leaderboard-position").numbers.published_reference_rows;
  for (const name of Object.keys(lb).sort()) {
    const id = `quoted-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    node(id, `${name} (quoted, not reproduced): ${lb[name]}`, "Entity", "quoted", "", "published leaderboard row; not run by us", "quoted");
    edge(id, "claim-leaderboard-position", "quoted_from");
  }
  edges.sort((x, y) => (x.a + x.relation + x.b < y.a + y.relation + y.b ? -1 : 1)); nodes.sort((x, y) => (x.id < y.id ? -1 : 1));
  return { sources, nodes, edges };
}

/* ---------- build ---------- */
export function build({ allowlist, repo, ref }) {
  validateAllowlist(allowlist);
  const read = (p) => readAllowed(allowlist, repo, ref, p);
  const packEntry = allowlist.sources.find((s) => s.role === "claims");
  const resEntry = allowlist.sources.find((s) => s.role === "narrative");
  const pack = JSON.parse(read(packEntry.path).buf.toString("utf8"));
  const claims = projectClaims(pack, packEntry.claim_status);
  const receipts = new Map();
  for (const s of allowlist.sources.filter((x) => x.role === "receipt" || x.role === "reference")) {
    const { buf } = read(s.path); receipts.set(s.path, { entry: s, sha256: s.sha256, bytes: buf.length, text: buf.toString("utf8") });
  }
  // The pack's own binding must hold: every published claim's evidence is allowlisted and its hash equals the pin.
  for (const c of claims) c.evidence.forEach((p, i) => {
    const r = receipts.get(p);
    if (!r) throw new AllowlistRefusal(`claim ${c.id} cites ${p}, which is not an allowlisted receipt`);
    if (`sha256:${r.sha256}` !== c.evidence_sha256[i]) throw new AllowlistRefusal(`claim ${c.id}: pack hash for ${p} differs from the pinned bytes`);
  });
  const resMd = read(resEntry.path).buf.toString("utf8");
  const { md, dropped } = projectResults(resMd, resEntry.keep_sections, resEntry.dropped_sections);
  const evaluators = [...resMd.matchAll(/^\| (ParseBench|OmniDocBench|olmOCR-Bench) \| [\d,]+ \| `([0-9a-f]+)` \|/gm)].map((m) => ({ name: m[1], rev: m[2], bench: m[1].toLowerCase() }));
  const docs = {};
  docs["ew-01-campaign-results.html"] = page("Campaign results", mdToHtml(md));
  docs["ew-02-claims-register.html"] = page("Claims register", `<h1>Claims register</h1>\n<p>Published claims only: ${claims.length}. Each carries its receipt hash.</p>\n` + claims.map((c) =>
    `<div class="rcpt"><h2>${esc(c.id)}</h2><p><strong>${esc(c.headline_en)}</strong></p><p>Status: ${esc(c.status)}.</p>` +
    (c.must_say_en ? `<p>${esc(c.must_say_en)}</p>` : "") + (c.conditions ? `<p lang="ko">${c.conditions.map(esc).join(" ")}</p>` : "") +
    (c.numbers ? kvTable(flatten(c.numbers).filter(([k]) => !/benchmark_slice|label_ko/.test(k))) : "") +
    c.evidence.map((p, i) => `<p>Receipt: <code>${esc(p)}</code> <code>${esc(c.evidence_sha256[i])}</code></p>`).join("") + "</div>").join("\n"));
  docs["ew-03-receipts-register.html"] = page("Receipts register", `<h1>Receipts register</h1>\n` + [...receipts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, r]) => {
    const citing = claims.filter((c) => c.evidence.includes(p)).map((c) => c.id).join(", ");
    const body = r.entry.decision === "YES" && p.endsWith(".json") ? (() => { const rows = flatten(JSON.parse(r.text)).filter(([k, v]) => !/^(source_artifacts|paths)/.test(k) && !/datasets[\\/]private|runpod/i.test(v)); return kvTable(rows.slice(0, 80)) + (rows.length > 80 ? `<p>${rows.length - 80} more keys are in the receipt file.</p>` : ""); })()
      : `<p>${r.entry.decision === "REF" ? "Source file: the page shows its path and hash; the file is not published." : "Numbers appear on the claims register; the receipt file itself is verified by hash."}</p>`;
    return `<div class="rcpt"><h2>${esc(p.split("/").pop())}</h2><p>Path <code>${esc(p)}</code></p><p>sha256 <code>${r.sha256}</code> (${r.bytes.toLocaleString("en-US")} bytes)</p><p>Cited by: ${esc(citing || "none")}</p>${body}</div>`;
  }).join("\n"));
  const corpus = buildCorpus(pack, receipts, evaluators);
  const files = { ...docs, "evidence-world-corpus.json": JSON.stringify(corpus) + "\n" };
  // Number audit (informational): numeric tokens of the rendered narrative that no published claim or allowlisted receipt contains.
  const haystack = JSON.stringify(claims) + [...receipts.values()].map((r) => r.text).join("\n");
  const norm = (t) => t.replace(/[,%]/g, "");
  const unbound = [...new Set([...md.matchAll(/\d[\d,]*\.?\d*%?/g)].map((m) => m[0]).filter((t) => norm(t).length > 1 && !haystack.includes(norm(t))))].sort();
  const manifest = {
    schema: "tavonel.evidence-world-input.v1", core_ref: ref, core_commit: allowlist.core.commit,
    sources: [...allowlist.sources].map((s) => ({ path: s.path, sha256: s.sha256, decision: s.decision, role: s.role })),
    claims_published: claims.map((c) => c.id), sections_dropped: dropped, unbound_numeric_tokens_in_narrative: unbound,
    documents: Object.entries(files).map(([name, body]) => ({ filename: name, sha256: sha256(body), bytes: Buffer.byteLength(body),
      estimated_pages: name.endsWith(".html") ? Math.ceil(body.replace(/<[^>]+>/g, "\n").split("\n").filter(Boolean).length / 48) + 1 : null })),
    print_profile: "chromium-print-letter-v1 (page.pdf Letter, 0.45in margins; see scripts/fetch-explore-sec-corpus.mjs)",
  };
  files["manifest.json"] = JSON.stringify(manifest, null, 2) + "\n";
  return { manifest, files };
}

function main(argv) {
  const arg = (k, d) => { const i = argv.indexOf(k); return i < 0 ? d : argv[i + 1]; };
  const allowlist = JSON.parse(readFileSync(join(HERE, "allowlist.json"), "utf8"));
  const repo = arg("--core-repo", process.env.TAVONEL_CORE_REPO ?? "D:/CodexProjects/ai-knowledge-compiler");
  const ref = arg("--ref", allowlist.core.ref);
  validateAllowlist(allowlist);
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--path") assertAllowed(allowlist, argv[i + 1]);
  const { manifest, files } = build({ allowlist, repo, ref });
  console.log(JSON.stringify({ mode: argv.includes("--write") ? "write" : "dry-run", documents: manifest.documents, dropped: manifest.sections_dropped.map((d) => d.section), unbound_numbers: manifest.unbound_numeric_tokens_in_narrative.length }, null, 1));
  if (argv.includes("--write")) {
    const out = arg("--out", "evidence-world-input"); mkdirSync(out, { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(out, name), body);
  }
}
if (process.argv[1]?.split("\\").join("/").endsWith("build-evidence-world-input.mjs")) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.name === "AllowlistRefusal" ? `REFUSED: ${e.message}` : e); process.exit(e.name === "AllowlistRefusal" ? 2 : 1); }
}
