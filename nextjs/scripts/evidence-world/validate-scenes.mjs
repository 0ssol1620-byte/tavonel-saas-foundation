/**
 * Evidence World scenes validator (WO-EVIDENCE-WORLD, PROMO-KIT). Deterministic, dry-run only: it reads and reports, it never renders.
 *
 * A scene may show a number only if it resolves, by claim id + path + format, to a number in the published claims pack, and the
 * receipt it shows must be the one the claim cites and must be on the allowlist (YES/PROJ/REF). The build FAILS otherwise.
 *
 *   node scripts/evidence-world/validate-scenes.mjs [scenes.json] [--emit-vtt DIR]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
export const PUBLISHED = Object.freeze(["approved", "conditional"]);
/* Words no scene may carry: router/Arena internals, IP/legal-hold material, withheld claims, internal slice names. */
/* Includes the eight technologies on the IP publication freeze (nothing may describe them at any depth) and the slice names that never render. */
export const INTERNALS = /router|routing|threshold|prompt|cost matrix|route feature|outcome dataset|\bROD\b|oracle|shadow|calibrat|\bFTO\b|patent|legal.?hold|disclosure|blind.?quality|hypothesis|quality.?retry|\.jsonl|benchmark_slice|recovery ladder|escalat|failure taxonom|reconcil|semantic identity|identity merge|lineage|atomic publish|world state|temporal resolution|\barena\b|second reader/i;
const RANKING = /\b(beat|beats|outperform\w*|ahead of|number one|best|leading|top-ranked|#1|wins?)\b/i;
const PRICE = /(price|pricing|retail|cheap\w*|per month|\/mo\b|\bplans?\b|competitor|\bvs\.?\b|cost less)/i;
export const FORMATS = Object.freeze({ video_16x9: [60, 90], video_9x16: [15, 30], video_1x1: [15, 30], loop: [5, 5] });

/* Paths are relative to a claim's `numbers`, separated by "/" (a key may contain dots: "published_reference_rows/Chandra OCR 0.1.0"). */
const get = (o, path) => path.split("/").reduce((x, k) => (x == null ? x : x[k]), o);
const path2 = (p) => p;
const FMT = {
  int: (v) => Number(v).toLocaleString("en-US"),
  pct2: (v) => `${(Number(v) * 100).toFixed(2)}%`,
  pctraw: (v) => `${v}%`,
  pct1: (v) => `${Number(v).toFixed(1)}%`,
  dec1: (v) => Number(v).toFixed(1),
  num: (v) => String(v),
  usd2: (v) => `$${Number(v).toFixed(2)}`,
  txt: (v) => String(v),
};
export const resolveRef = (pack, ref) => {
  const claim = pack.claims.find((c) => c.id === ref.claim);
  if (!claim) return { error: `unknown claim ${ref.claim}` };
  if (!PUBLISHED.includes(claim.status)) return { error: `claim ${ref.claim} is ${claim.status}, not publishable` };
  const v = get(claim.numbers, path2(ref.path));
  if (v == null || typeof v === "object") return { error: `${ref.claim}:${ref.path} is not a number in the pack` };
  if (!FMT[ref.fmt]) return { error: `unknown format ${ref.fmt}` };
  return { value: v, display: FMT[ref.fmt](v), claim };
};
/** Template tokens look like {claim-id:numbers.path|fmt}; literal digits in a template are not allowed. */
export function renderTemplate(pack, template) {
  const errors = []; const refs = [];
  const text = template.replace(/\{([a-z0-9-]+):([^|}]+)\|([a-z0-9]+)\}/g, (_, claim, path, fmt) => {
    const r = resolveRef(pack, { claim, path, fmt });
    if (r.error) { errors.push(r.error); return "?"; }
    refs.push(claim); return r.display;
  });
  if (/\d/.test(template.replace(/\{[^}]*\}/g, ""))) errors.push(`template has a literal digit: ${template}`);
  return { text, errors, refs };
}
const tokens = (s) => [...s.matchAll(/\$?\d[\d,]*\.?\d*%?/g)].map((m) => m[0]);

export function validateScenes(scenes, { pack, allowlist }) {
  const errors = []; const err = (id, m) => errors.push(`${id}: ${m}`);
  const publishedIds = new Set(pack.claims.filter((c) => PUBLISHED.includes(c.status)).map((c) => c.id));
  const allowed = new Map(allowlist.sources.map((s) => [s.path, s]));
  if (scenes.schema !== "tavonel.evidence-world-scenes.v1") err("file", "bad schema");
  const moments = new Map();
  for (const m of scenes.proof_moments ?? []) {
    const id = m.id ?? "?"; if (moments.has(id)) err(id, "duplicate id"); moments.set(id, m);
    const text = [m.question, m.caption?.template, m.caption?.en, m.motion?.what_changes, m.motion?.why, ...(m.on_screen ?? []).map((o) => o.label), ...(m.steps ?? []).map((s) => `${s.do} ${s.expect ?? ""}`)].filter(Boolean).join(" \n ");
    if (INTERNALS.test(text)) err(id, `internal or withheld wording: ${text.match(INTERNALS)[0]}`);
    if (!m.question || !m.page_url?.startsWith("/") || !(m.steps?.length > 0)) err(id, "needs question, page_url and steps");
    if (!(m.duration_s > 0)) err(id, "needs duration_s");
    if (!m.motion?.what_changes || !m.motion?.why || !m.motion?.reduced_motion) err(id, "motion must say what changes, why, and the reduced-motion fallback");
    if (!m.caption?.template || !m.caption?.en) err(id, "needs caption.template and caption.en");
    for (const d of m.requires_decisions ?? []) if (!scenes.decisions?.[d]) err(id, `requires unknown decision ${d}`);
    const cited = new Set(m.claims ?? []);
    for (const c of cited) if (!publishedIds.has(c)) err(id, `claim ${c} is not published (withheld or unknown)`);
    // receipts: shown hash must be the claim's own evidence, and on the allowlist
    for (const r of m.receipts ?? []) {
      const a = allowed.get(r.path);
      if (!a) err(id, `receipt ${r.path} is not on the allowlist (NO/HOLD or unknown)`);
      else if (a.sha256 !== r.sha256) err(id, `receipt ${r.path} sha256 differs from the pinned bytes`);
      const owners = pack.claims.filter((c) => cited.has(c.id) && [].concat(c.evidence).includes(r.path) && [].concat(c.evidence_sha256).includes(`sha256:${r.sha256}`));
      if (!owners.length) err(id, `receipt ${r.path} is not cited by any claim of this scene`);
    }
    for (const c of cited) {
      const claim = pack.claims.find((x) => x.id === c);
      for (const [i, p] of [].concat(claim?.evidence ?? []).entries()) if (!(m.receipts ?? []).some((r) => r.path === p)) err(id, `claim ${c} receipt ${p} (${[].concat(claim.evidence_sha256)[i].slice(0, 19)}) is not shown`);
    }
    // on-screen numbers
    const bound = new Set();
    for (const o of m.on_screen ?? []) {
      if (!cited.has(o.claim)) err(id, `on-screen number from ${o.claim} but the scene does not cite it`);
      const r = resolveRef(pack, o);
      if (r.error) { err(id, r.error); continue; }
      if (r.display !== o.display) err(id, `on-screen ${o.claim}:${o.path} shows ${o.display}, the pack gives ${r.display}`);
      bound.add(r.display);
      if (o.kind === "rate") {
        const d = o.denominator && resolveRef(pack, o.denominator);
        if (!d || d.error) err(id, `rate ${o.claim}:${o.path} has no resolvable denominator`);
        else { if (d.display !== o.denominator.display) err(id, `denominator ${o.denominator.display} != ${d.display}`); bound.add(d.display); if (!o.denominator.label) err(id, "denominator needs a label"); }
      } else if (["score", "value"].includes(o.kind) && !o.basis) err(id, `${o.kind} ${o.claim}:${o.path} needs a basis (what it is measured over)`);
      else if (!["rate", "score", "count", "quoted", "value"].includes(o.kind)) err(id, `unknown kind ${o.kind}`);
      if (o.claim === "leaderboard-position" && /published_reference_rows/.test(o.path) && !(o.kind === "quoted" && o.quoted?.source && o.quoted?.retrieved)) err(id, "competitor numbers must be kind quoted with source and retrieved date");
    }
    // caption: template resolves to the stored text, and every number in it is bound
    const t = renderTemplate(pack, m.caption?.template ?? "");
    t.errors.forEach((e) => err(id, e));
    if (t.text !== m.caption?.en) err(id, `caption.en is stale: regenerate from the template (${t.text})`);
    t.refs.forEach((c) => !cited.has(c) && err(id, `caption cites ${c}, which the scene does not cite`));
    for (const tok of tokens(m.caption?.en ?? "")) if (!bound.has(tok) && !t.text.includes(tok)) err(id, `caption number ${tok} is not bound`);
    for (const o of m.on_screen ?? []) for (const tok of tokens(o.label ?? "")) err(id, `label carries a bare number ${tok}: put it in on_screen as a bound ref`);
    // claim-specific rules
    const all = `${m.caption?.en} ${(m.on_screen ?? []).map((o) => o.label).join(" ")}`;
    if (cited.has("completion-rate") && /accuracy/i.test(all) && !["benchmark-accuracy", "accuracy-by-document-type", "customer-facing-fidelity"].some((c) => cited.has(c))) err(id, "completion is never called accuracy");
    if (cited.has("cost-per-page")) {
      if (!/GPU cost/.test(all)) err(id, "cost scene must say GPU cost");
      if (PRICE.test(all) || cited.has("leaderboard-position")) err(id, "GPU cost never sits beside prices, plans or competitors");
    }
    if (cited.has("leaderboard-position")) { if (!/quoted/i.test(all)) err(id, "leaderboard scene must say quoted"); if (RANKING.test(all)) err(id, "no ranking verbs against quoted rows"); }
    if (cited.has("accuracy-by-document-type")) {
      const rows = (pack.claims.find((c) => c.id === "accuracy-by-document-type").numbers ?? []).length;
      for (let i = 0; i < rows; i++) if (!(m.on_screen ?? []).some((o) => o.claim === "accuracy-by-document-type" && path2(o.path).startsWith(`${i}/`))) err(id, `document-type table must show every row (row ${i} missing, the low-quality scan row stays)`);
    }
    for (const c of cited) {
      const claim = pack.claims.find((x) => x.id === c);
      if (claim?.status === "conditional" && !m.conditions_shown) err(id, `conditional claim ${c} needs conditions_shown`);
    }
  }
  for (const [name, f] of Object.entries(scenes.formats ?? {})) {
    const range = FORMATS[f.kind]; if (!range) { err(name, `unknown format kind ${f.kind}`); continue; }
    const total = (f.moments ?? []).reduce((s, id) => s + (moments.get(id)?.duration_s ?? NaN), 0);
    for (const id of f.moments ?? []) if (!moments.has(id)) err(name, `unknown moment ${id}`);
    if (!(total >= range[0] && total <= range[1])) err(name, `duration ${total}s outside ${range[0]}-${range[1]}s`);
    const cs = new Set((f.moments ?? []).flatMap((id) => moments.get(id)?.claims ?? []));
    if (cs.has("cost-per-page") && cs.has("leaderboard-position")) err(name, "GPU cost and quoted competitor rows in one film");
  }
  for (const s of [...(scenes.stills ?? []), ...(scenes.journal_embeds ?? [])]) if (!moments.has(s.moment)) err("stills", `unknown moment ${s.moment}`);
  const v = scenes.video_spec ?? {};
  if (v.codec !== "h264" || v.pix_fmt !== "yuv420p" || v.height !== 1080 || v.captions !== "webvtt-sidecar" || v.burned_in_text !== false || v.deterministic_capture !== true) err("video_spec", "must be h264 yuv420p, 1080p, WebVTT sidecar, no burned-in text, deterministic capture");
  return errors;
}

/** Founder decisions a scene waits on: [{ format, moment, decision }] for every still-pending one. A release build fails on any. */
export function pendingDecisions(scenes) {
  return Object.entries(scenes.formats ?? {}).flatMap(([format, f]) => (f.moments ?? []).flatMap((id) =>
    (scenes.proof_moments.find((m) => m.id === id)?.requires_decisions ?? []).filter((d) => scenes.decisions?.[d]?.status !== "resolved").map((decision) => ({ format, moment: id, decision }))));
}

/** WebVTT sidecar per format: one cue per moment, offsets accumulate. */
export function emitVtt(scenes, formatName) {
  const f = scenes.formats[formatName]; let t = 0; const ts = (s) => new Date(s * 1000).toISOString().slice(11, 23);
  const cues = f.moments.map((id) => { const m = scenes.proof_moments.find((x) => x.id === id); const cue = `${ts(t + 0.4)} --> ${ts(t + m.duration_s - 0.4)}\n${m.caption.en}`; t += m.duration_s; return cue; });
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function main(argv) {
  const file = argv.find((a) => a.endsWith(".json")) ?? join(ROOT, "content/evidence-world/scenes.json");
  const scenes = JSON.parse(readFileSync(file, "utf8"));
  const pack = JSON.parse(readFileSync(join(ROOT, "content/evidence/public-claims-pack.json"), "utf8"));
  const allowlist = JSON.parse(readFileSync(join(HERE, "allowlist.json"), "utf8"));
  const errors = validateScenes(scenes, { pack, allowlist });
  if (errors.length) { console.error(errors.map((e) => `FAIL ${e}`).join("\n")); process.exit(1); }
  const i = argv.indexOf("--emit-vtt");
  if (i >= 0) { mkdirSync(argv[i + 1], { recursive: true }); for (const n of Object.keys(scenes.formats)) if (scenes.formats[n].kind !== "loop") writeFileSync(join(argv[i + 1], `${n}.en.vtt`), emitVtt(scenes, n)); }
  console.log(`ok: ${scenes.proof_moments.length} proof moments, ${Object.keys(scenes.formats).length} formats`);
  const pending = pendingDecisions(scenes);
  for (const p of pending) console.log(`PENDING ${p.decision}: ${p.format} / ${p.moment}`);
  if (pending.length && argv.includes("--release")) process.exit(1);
}
if (process.argv[1]?.split("\\").join("/").endsWith("validate-scenes.mjs")) main(process.argv.slice(2));
