/**
 * Regenerates content/evidence-world/scenes.json from the claims pack: every display string and caption is resolved from the pack, never typed.
 * A data change in the pack therefore regenerates the scenes; lib/evidence-world-scenes.test.ts fails while the committed file is stale.
 *   node scripts/evidence-world/make-scenes.mjs [out.json]   (default: content/evidence-world/scenes.json)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderTemplate, resolveRef } from "./validate-scenes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

export function buildScenes(pack = JSON.parse(readFileSync(join(ROOT, "content/evidence/public-claims-pack.json"), "utf8")), allow = JSON.parse(readFileSync(join(HERE, "allowlist.json"), "utf8"))) {
const claim = (id) => pack.claims.find((c) => c.id === id);
const ref = (c, path, fmt) => { const r = resolveRef(pack, { claim: c, path, fmt }); if (r.error) throw new Error(r.error); return { claim: c, path, fmt, display: r.display }; };
const item = (kind, label, c, path, fmt, extra = {}) => ({ kind, label, ...ref(c, path, fmt), ...extra });
const rate = (label, c, path, fmt, dc, dpath, dlabel) => item("rate", label, c, path, fmt, { denominator: { ...ref(dc, dpath, "int"), label: dlabel } });
const receipts = (ids) => ids.flatMap((id) => [].concat(claim(id).evidence).map((p) => ({ path: p, sha256: allow.sources.find((s) => s.path === p).sha256 })));
const cap = (template) => { const t = renderTemplate(pack, template); if (t.errors.length) throw new Error(t.errors.join("; ")); return { template, en: t.text, ko: null, ko_status: "pending translation; numbers come from the same template" }; };
const T = (c, p, f) => `{${c}:${p}|${f}}`;
const BASIS_OLM = "mean of the eight category pass rates";

const steps = (claimId, page, extra = []) => [
  { do: `goto ${page}`, expect: "the claim list is visible" },
  { do: `click [data-claim-id="${claimId}"] [data-number]`, expect: "[data-testid=evidence-inspector] opens beside the number" },
  { do: "read [data-testid=denominator]", expect: "numerator and denominator are on screen with their unit" },
  { do: "read [data-testid=receipt-sha256]", expect: "the first twelve hex digits of the receipt hash match the claim" },
  ...extra,
  { do: "click [data-testid=open-region]", expect: "the campaign-results page opens and [data-region-highlight] frames the sentence the number comes from" },
];
const motion = (what, why) => ({ what_changes: what, why, reduced_motion: "static frame: the inspector open with the number, denominator and hash visible; the highlight is a solid outline" });
const P = "/how-we-know";
const rows = claim("accuracy-by-document-type").numbers.map((_, i) => i);

const moments = [
  { id: "PM-09", question: "What was measured, and over how many documents?", page_url: P, claims: ["corpus-scale"], duration_s: 10,
    steps: steps("corpus-scale", P),
    on_screen: [item("count", "Documents evaluated", "corpus-scale", "documents", "int"), item("count", "olmOCR-Bench documents", "corpus-scale", "per_benchmark/olmocr-bench", "int"), item("count", "OmniDocBench documents", "corpus-scale", "per_benchmark/omnidocbench", "int"), item("count", "ParseBench documents", "corpus-scale", "per_benchmark/parsebench", "int")],
    caption: cap(`${T("corpus-scale", "documents", "int")} documents across three public benchmarks: olmOCR-Bench ${T("corpus-scale", "per_benchmark/olmocr-bench", "int")}, OmniDocBench ${T("corpus-scale", "per_benchmark/omnidocbench", "int")}, ParseBench ${T("corpus-scale", "per_benchmark/parsebench", "int")}, scored by the official evaluators.`),
    motion: motion("the three benchmark counts resolve into the total as the inspector opens", "the total is the sum of its named parts, so the parts appear first") },
  { id: "PM-01", question: "Of the documents evaluated, how many produced output?", page_url: P, claims: ["completion-rate"], duration_s: 9,
    steps: steps("completion-rate", P),
    on_screen: [rate("Documents that produced output", "completion-rate", "completion_fraction", "pct2", "completion-rate", "planned", "documents planned"), item("count", "Documents that produced output", "completion-rate", "resolved", "int")],
    caption: cap(`${T("completion-rate", "completion_fraction", "pct2")} of documents produced output: ${T("completion-rate", "resolved", "int")} of ${T("completion-rate", "planned", "int")}.`),
    motion: motion("the percentage splits into its numerator and denominator", "a rate is only readable with the count it was taken over") },
  { id: "PM-02", question: "Of the documents that failed, how many were recovered?", page_url: P, claims: ["recovery-rate"], duration_s: 9,
    steps: steps("recovery-rate", P),
    on_screen: [rate("Failed documents recovered", "recovery-rate", "rate", "pct2", "recovery-rate", "needed_recovery", "documents that needed recovery"), item("count", "Documents recovered", "recovery-rate", "recovered", "int")],
    caption: cap(`Of the documents that failed, ${T("recovery-rate", "rate", "pct2")} were recovered: ${T("recovery-rate", "recovered", "int")} of ${T("recovery-rate", "needed_recovery", "int")}.`),
    motion: motion("the denominator changes from the whole corpus to the failed documents only", "the denominator is the point of this number; the change makes it visible") },
  { id: "PM-03", question: "What does the recovery lane add on the same pipeline?", page_url: P, claims: ["recovery-contribution-olmocr"], duration_s: 15,
    steps: steps("recovery-contribution-olmocr", P),
    on_screen: [item("score", "olmOCR-Bench score, recovery on", "recovery-contribution-olmocr", "with_recovery", "dec1", { basis: BASIS_OLM }), item("score", "olmOCR-Bench score, recovery off", "recovery-contribution-olmocr", "without_recovery", "dec1", { basis: BASIS_OLM }),
      item("count", "Rule failures, recovery on", "recovery-contribution-olmocr", "rule_failures_with", "int"), item("count", "Rule failures, recovery off", "recovery-contribution-olmocr", "rule_failures_without", "int")],
    caption: cap(`Same pipeline, recovery lane switched off: the olmOCR-Bench score goes from ${T("recovery-contribution-olmocr", "with_recovery", "dec1")} to ${T("recovery-contribution-olmocr", "without_recovery", "dec1")}.`),
    motion: motion("one toggle flips; the score bar moves between the two values and everything else stays fixed", "a single-variable comparison should look like one change") },
  { id: "PM-05", question: "What is the headline score, and what is it a score over?", page_url: P, claims: ["benchmark-accuracy"], duration_s: 12,
    steps: steps("benchmark-accuracy", P),
    on_screen: [item("score", "olmOCR-Bench overall", "benchmark-accuracy", "overall_percent", "pct1", { basis: BASIS_OLM }), item("count", "Checks passed", "benchmark-accuracy", "checks_passed", "int"), item("count", "Checks in total", "benchmark-accuracy", "checks_total", "int"),
      item("value", "Confidence interval, low", "benchmark-accuracy", "confidence_interval_95/0", "num", { basis: "olmOCR-Bench overall score" }), item("value", "Confidence interval, high", "benchmark-accuracy", "confidence_interval_95/1", "num", { basis: "olmOCR-Bench overall score" })],
    caption: cap(`${T("benchmark-accuracy", "overall_percent", "pct1")} on olmOCR-Bench overall; ${T("benchmark-accuracy", "checks_passed", "int")} of ${T("benchmark-accuracy", "checks_total", "int")} checks passed.`),
    motion: motion("the overall score and the check counts sit side by side and are not merged", "they are two different measures and the page keeps them apart") },
  { id: "PM-04", question: "How does it do on each type of document?", page_url: P, claims: ["accuracy-by-document-type"], duration_s: 12,
    steps: steps("accuracy-by-document-type", P),
    on_screen: rows.flatMap((i) => [
      rate(claim("accuracy-by-document-type").numbers[i].label_en, "accuracy-by-document-type", `${i}/accuracy_percent`, "pct1", "accuracy-by-document-type", `${i}/checks_total`, "checks in this type"),
      item("count", `${claim("accuracy-by-document-type").numbers[i].label_en}, checks passed`, "accuracy-by-document-type", `${i}/checks_passed`, "int")]),
    caption: cap("Pass rates on olmOCR-Bench for each of the eight document types, checks passed over checks in the type."),
    motion: motion("the eight rows fill in order, all of them, at one pace", "no row is faster or slower than another, so none is emphasised or hidden") },
  { id: "PM-06", question: "Where does that score sit on the published board?", page_url: P, claims: ["leaderboard-position"], duration_s: 15, conditions_shown: true,
    steps: steps("leaderboard-position", P, [{ do: "read [data-testid=conditions]", expect: "the conditions of the claim are on screen" }]),
    on_screen: [item("score", "Measured here", "leaderboard-position", "our_score", "dec1", { basis: "olmOCR-Bench overall" }),
      ...["Chandra OCR 0.1.0", "olmOCR v0.4.0", "PaddleOCR-VL", "Mistral OCR API"].map((n) => item("quoted", "Published row, quoted", "leaderboard-position", `published_reference_rows/${n}`, "dec1", { quoted: { name: n, source: "github.com/allenai/olmocr published board", retrieved: "2026-08-08" } }))],
    caption: cap(`Measured here: ${T("leaderboard-position", "our_score", "dec1")}. Quoted from the published board, not reproduced: ${T("leaderboard-position", "published_reference_rows/Chandra OCR 0.1.0", "dec1")}, ${T("leaderboard-position", "published_reference_rows/olmOCR v0.4.0", "dec1")}, ${T("leaderboard-position", "published_reference_rows/PaddleOCR-VL", "dec1")}, ${T("leaderboard-position", "published_reference_rows/Mistral OCR API", "dec1")}.`),
    motion: motion("quoted rows appear in a different style from the measured row", "the style difference is the quotation mark: these were not run by us") },
  { id: "PM-07", question: "What does it cost in GPU time to read a page?", page_url: P, claims: ["cost-per-page"], duration_s: 10, conditions_shown: true,
    steps: steps("cost-per-page", P, [{ do: "read [data-testid=conditions]", expect: "the conditions of the claim are on screen" }]),
    on_screen: [item("value", "GPU cost per thousand pages, healthy worker", "cost-per-page", "gpu_cost_per_1000_pages_healthy", "usd2", { basis: "raw GPU cost per thousand pages" }), item("value", "GPU cost per thousand pages, whole campaign with failures", "cost-per-page", "gpu_cost_per_1000_pages_including_failures", "usd2", { basis: "raw GPU cost per thousand pages" }), item("count", "Pages per pod-hour, healthy worker", "cost-per-page", "throughput_pages_per_pod_hour", "int")],
    caption: cap(`GPU cost: ${T("cost-per-page", "gpu_cost_per_1000_pages_healthy", "usd2")} per thousand pages on a healthy worker; ${T("cost-per-page", "gpu_cost_per_1000_pages_including_failures", "usd2")} across the whole campaign, failures included.`),
    motion: motion("both GPU-cost figures share one axis and one label", "they are the same measure over two populations") },
  { id: "PM-08", question: "Can it publish a broken link or lose a file?", page_url: P, claims: ["compilation-guarantees"], duration_s: 10,
    steps: steps("compilation-guarantees", P),
    on_screen: [item("count", "Unresolved links in emitted output", "compilation-guarantees", "broken_links_in_output", "int"), item("count", "Documents exercised", "compilation-guarantees", "documents_exercised", "int"), item("count", "Files lost silently", "compilation-guarantees", "files_lost_silently", "int"), item("count", "Merge policies tested", "compilation-guarantees", "merge_policies_tested", "int")],
    caption: cap(`Structural guarantees of the compiled output: ${T("compilation-guarantees", "broken_links_in_output", "int")} unresolved links across ${T("compilation-guarantees", "documents_exercised", "int")} documents exercised, ${T("compilation-guarantees", "files_lost_silently", "int")} files lost silently across ${T("compilation-guarantees", "merge_policies_tested", "int")} merge policies.`),
    motion: motion("the zero counts hold still while the exercised count runs up", "a zero only means something next to what was exercised") },
  { id: "PM-10", question: "Do the other two benchmarks agree?", page_url: P, claims: ["recovery-contribution-parsebench", "recovery-contribution-omnidocbench"], duration_s: 12,
    steps: [...steps("recovery-contribution-parsebench", P).slice(0, 4), { do: `click [data-claim-id="recovery-contribution-omnidocbench"] [data-number]`, expect: "the inspector switches to the second claim and its receipts" }],
    on_screen: [item("count", "ParseBench rule failures, recovery on", "recovery-contribution-parsebench", "rule_failures_with", "int"), item("count", "ParseBench rule failures, recovery off", "recovery-contribution-parsebench", "rule_failures_without", "int"),
      item("score", "OmniDocBench text edit distance, recovery on (lower is better)", "recovery-contribution-omnidocbench", "text_edit_distance_with", "num", { basis: "OmniDocBench text edit distance" }), item("score", "OmniDocBench text edit distance, recovery off (lower is better)", "recovery-contribution-omnidocbench", "text_edit_distance_without", "num", { basis: "OmniDocBench text edit distance" })],
    caption: cap(`Recovery switched off: ParseBench rule failures go from ${T("recovery-contribution-parsebench", "rule_failures_with", "int")} to ${T("recovery-contribution-parsebench", "rule_failures_without", "int")}; OmniDocBench text edit distance from ${T("recovery-contribution-omnidocbench", "text_edit_distance_with", "num")} to ${T("recovery-contribution-omnidocbench", "text_edit_distance_without", "num")}, where lower is better.`),
    motion: motion("absolute counts, not rates, are shown for ParseBench", "the pack says a rate alone would make no-recovery look better") },
  { id: "PM-11", question: "How is a claim connected to the document it came from?", page_url: "/", claims: ["completion-rate"], duration_s: 5,
    steps: [{ do: "goto / and choose the Evidence World option of the graph hero", expect: "the evidence graph is drawn by the same renderer as the reference World" }, { do: "wait 0.4 s, then trace the supported_by edge from claim node completion-rate", expect: "the claim node, its edge and its receipt node light in sequence" }],
    on_screen: [], caption: cap("A claim, its receipt, and the source it came from."),
    motion: motion("one edge lights from claim to receipt, then the loop restarts from rest", "it shows the single relationship the whole World is built on") },
].map((m) => ({ ...m, receipts: receipts(m.claims), sha256_shown: "first twelve hex digits", ...(m.claims.some((c) => [].concat(claim(c).evidence).some((p) => /completion-ledger/.test(p))) ? { requires_decisions: ["ledger-bytes"] } : {}) }));

const out = {
  schema: "tavonel.evidence-world-scenes.v1",
  as_of: "campaign receipts dated 2026-08-02 to 2026-08-08; results document as of 2026-08-09",
  claims_pack: { path: "content/evidence/public-claims-pack.json", sha256: allow.sources.find((s) => s.role === "claims").sha256, receipt_sha256: pack.receipt_sha256 },
  decisions: { "ledger-bytes": { status: "pending", question: "completion-rate and recovery-rate cite the completion ledger, which the live site does not serve (lib/home-measures.ts: its bytes name recovery trees and rounds; the recovery ladder is on the IP publication freeze). Serve the bytes (the IP registry lists the artifacts as already public and immutable), or keep a hash-only receipt, in which case a visitor cannot fetch what the number links to.", owner: "founder" } },
  ui_contract: "planned selectors (data-claim-id, data-number, data-testid=evidence-inspector|denominator|receipt-sha256|open-region|conditions, data-region-highlight): see SITE-PLAN.md section 2; the pages are not built yet",
  video_spec: { codec: "h264", profile: "high", pix_fmt: "yuv420p", height: 1080, fps: 30, captions: "webvtt-sidecar", burned_in_text: false, voice: "none", deterministic_capture: true,
    capture: "scripted pointer events on the production build in a fixed viewport, fixed clock, animations driven by the scene timeline, no live network beyond the page itself; two captures of one scene must be frame-identical" },
  formats: {
    hero_16x9: { kind: "video_16x9", size: [1920, 1080], moments: ["PM-09", "PM-01", "PM-02", "PM-03", "PM-05", "PM-04", "PM-08", "PM-10"] },
    social_9x16_recovery: { kind: "video_9x16", size: [1080, 1920], moments: ["PM-02", "PM-03"] },
    social_9x16_structure: { kind: "video_9x16", size: [1080, 1920], moments: ["PM-01", "PM-08"] },
    social_9x16_gpu: { kind: "video_9x16", size: [1080, 1920], moments: ["PM-07", "PM-09"] },
    social_1x1_recovery: { kind: "video_1x1", size: [1080, 1080], moments: ["PM-03"] },
    social_1x1_board: { kind: "video_1x1", size: [1080, 1080], moments: ["PM-06"] },
    loop_home: { kind: "loop", size: [1920, 1080], moments: ["PM-11"], note: "5 s seamless loop for the home graph hero; static first frame as the reduced-motion fallback" },
  },
  stills: moments.filter((m) => m.on_screen.length).map((m) => ({ id: `og-${m.id.toLowerCase()}`, moment: m.id, size: [1200, 630], frame: "last frame of the moment, inspector open" })),
  journal_embeds: ["PM-01", "PM-02", "PM-03", "PM-04", "PM-08"].map((id) => ({ moment: id, width: 720, form: "mp4 + vtt sidecar + poster" })),
  proof_moments: moments,
};
  return out;
}

if (process.argv[1]?.split("\\").join("/").endsWith("make-scenes.mjs")) {
  const dest = process.argv[2] ?? join(ROOT, "content/evidence-world/scenes.json");
  writeFileSync(dest, JSON.stringify(buildScenes(), null, 2) + "\n");
  console.log("scenes ->", dest);
}
