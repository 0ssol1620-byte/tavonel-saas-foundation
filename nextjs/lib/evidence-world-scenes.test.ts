import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildScenes } from "../scripts/evidence-world/make-scenes.mjs";
import { emitVtt, pendingDecisions, renderTemplate, validateScenes } from "../scripts/evidence-world/validate-scenes.mjs";

const read = (p: string) => JSON.parse(readFileSync(join(__dirname, "..", p), "utf8"));
const pack = read("content/evidence/public-claims-pack.json");
const allowlist = read("scripts/evidence-world/allowlist.json");
const scenes = read("content/evidence-world/scenes.json");
const check = (s: unknown) => validateScenes(s, { pack, allowlist });
const clone = () => JSON.parse(JSON.stringify(scenes));
const setCaption = (m: any, template: string) => { m.caption.template = template; m.caption.en = renderTemplate(pack, template).text; };
const moment = (s: any, id: string) => s.proof_moments.find((m: any) => m.id === id);

describe("evidence world scenes", () => {
  it("accepts the committed scenes: every number resolves to a published claim and every receipt to the allowlist", () => {
    expect(check(scenes)).toEqual([]);
  });

  it("is exactly what the generator produces from the claims pack: a data change regenerates it", () => {
    expect(buildScenes()).toEqual(scenes);
  });

  it("rejects an on-screen number the pack does not contain", () => {
    const s = clone(); moment(s, "PM-01").on_screen[0].display = "99.99%";
    expect(check(s).join("\n")).toMatch(/PM-01: on-screen completion-rate:completion_fraction shows 99.99%, the pack gives 99.98%/);
  });

  it("rejects a caption with a number that is not bound by a template ref", () => {
    const s = clone(); moment(s, "PM-02").caption.template = "Nearly 100 of the documents that failed were recovered.";
    expect(check(s).join("\n")).toMatch(/literal digit/);
  });

  it("rejects a stale caption (data changed, text not regenerated)", () => {
    const s = clone(); moment(s, "PM-02").caption.en = "Of the documents that failed, 99.95% were recovered: 1,796 of 1,797.";
    expect(check(s).join("\n")).toMatch(/caption.en is stale/);
  });

  it("rejects a scene that cites a withheld claim or a HOLD/NO receipt", () => {
    const s = clone(); const m = moment(s, "PM-01");
    m.claims.push("blind-quality-detection");
    expect(check(s).join("\n")).toMatch(/blind-quality-detection is not published/);
    const t = clone(); moment(t, "PM-01").receipts.push({ path: "docs/evidence/artifacts/folynta-blind-quality-detection-2026-08-08.json", sha256: "287532aece64e8973bb95fe244c5cb41dc93517b683f24c7262ac547add6b3e7" });
    expect(check(t).join("\n")).toMatch(/not on the allowlist/);
    const u = clone(); moment(u, "PM-01").receipts.push({ path: "research/model_arena_20260903/reports/complementarity_20260906/complementarity_oracle_matrix.json", sha256: "0".repeat(64) });
    expect(check(u).join("\n")).toMatch(/not on the allowlist/);
  });

  it("rejects a receipt whose hash is not the claim's", () => {
    const s = clone(); moment(s, "PM-01").receipts[0].sha256 = "f".repeat(64);
    expect(check(s).join("\n")).toMatch(/differs from the pinned bytes/);
  });

  it("rejects router internals and withheld-hypothesis wording", () => {
    for (const word of ["router thresholds", "the cost matrix", "the prompt", "outcome dataset", "blind quality detection"]) {
      const s = clone(); moment(s, "PM-01").steps[0].expect = `shows ${word}`;
      expect(check(s).join("\n")).toMatch(/internal or withheld wording/);
    }
  });

  it("holds the claim-specific rules: completion is not accuracy, rates carry denominators, the low-quality row stays, quotes are quoted, GPU cost has no prices", () => {
    let s = clone(); setCaption(moment(s, "PM-01"), "{completion-rate:completion_fraction|pct2} accuracy.");
    expect(check(s).join("\n")).toMatch(/completion is never called accuracy/);
    s = clone(); delete moment(s, "PM-01").on_screen[0].denominator;
    expect(check(s).join("\n")).toMatch(/no resolvable denominator/);
    s = clone(); moment(s, "PM-04").on_screen = moment(s, "PM-04").on_screen.filter((o: any) => !o.path.startsWith("7/"));
    expect(check(s).join("\n")).toMatch(/every row \(row 7 missing, the low-quality scan row stays\)/);
    s = clone(); moment(s, "PM-06").on_screen[1].kind = "value"; moment(s, "PM-06").on_screen[1].basis = "x";
    expect(check(s).join("\n")).toMatch(/competitor numbers must be kind quoted/);
    s = clone(); setCaption(moment(s, "PM-06"), "{leaderboard-position:our_score|dec1} beats {leaderboard-position:published_reference_rows/Mistral OCR API|dec1}, quoted.");
    expect(check(s).join("\n")).toMatch(/no ranking verbs/);
    s = clone(); setCaption(moment(s, "PM-07"), "GPU cost: {cost-per-page:gpu_cost_per_1000_pages_healthy|usd2}, cheaper than any plan.");
    expect(check(s).join("\n")).toMatch(/never sits beside prices/);
    s = clone(); s.formats.hero_16x9.moments.push("PM-07", "PM-06");
    expect(check(s).join("\n")).toMatch(/GPU cost and quoted competitor rows in one film/);
  });

  it("holds the format rules: duration windows and the encode spec", () => {
    let s = clone(); s.formats.social_1x1_recovery.moments = ["PM-11"];
    expect(check(s).join("\n")).toMatch(/duration 5s outside 15-30s/);
    s = clone(); s.video_spec.burned_in_text = true;
    expect(check(s).join("\n")).toMatch(/no burned-in text/);
  });

  it("names the technologies on the IP publication freeze as internal wording, and reports the founder decisions a film still waits on", () => {
    for (const word of ["the recovery ladder", "atomic publish", "semantic identity", "the Arena", "lineage"]) {
      const s = clone(); moment(s, "PM-03").steps[0].expect = `shows ${word}`;
      expect(check(s).join(" | ")).toMatch(/internal or withheld wording/);
    }
    expect(pendingDecisions(scenes).map((p: any) => `${p.format}/${p.moment}/${p.decision}`)).toEqual(["hero_16x9/PM-09/ledger-bytes", "hero_16x9/PM-01/ledger-bytes", "hero_16x9/PM-02/ledger-bytes", "social_9x16_recovery/PM-02/ledger-bytes", "social_9x16_structure/PM-01/ledger-bytes", "social_9x16_gpu/PM-09/ledger-bytes", "loop_home/PM-11/ledger-bytes"]);
    const r = clone(); r.decisions["ledger-bytes"].status = "resolved";
    expect(pendingDecisions(r)).toEqual([]);
  });

  it("emits WebVTT sidecars from the same captions", () => {
    const vtt = emitVtt(scenes, "social_9x16_recovery");
    expect(vtt.startsWith("WEBVTT\n\n00:00:00.400 --> ")).toBe(true);
    expect(vtt).toContain("99.94%");
  });
});
