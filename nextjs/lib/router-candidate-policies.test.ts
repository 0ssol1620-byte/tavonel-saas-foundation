import { describe, expect, it } from "vitest";
import { ABSTAIN, candidateChoices, CANDIDATE_POLICIES, preReadFeatures } from "./router-candidate-policies";

describe("candidate policies (pre-read only, never executed)", () => {
  it("measures only what the listing proves: a sanitized.pdf is a pdf, anything else is not measured", () => {
    expect(preReadFeatures({ sanitizedKey: "w/doc/ver/sanitized.pdf" })).toEqual({ media_type: "application/pdf" });
    expect(preReadFeatures({ sanitizedKey: "w/doc/ver/ocr.json" })).toBeNull();
    expect(preReadFeatures({ sanitizedKey: null })).toBeNull();
  });

  it("the text-layer gate abstains until a text-layer feature exists, then follows it", () => {
    expect(candidateChoices({ media_type: "application/pdf" }).pre_text_layer_gate_v1).toBe(ABSTAIN);
    expect(candidateChoices({ media_type: "application/pdf", text_layer: "present" }).pre_text_layer_gate_v1).toBe("native_text");
    expect(candidateChoices({ media_type: "application/pdf", text_layer: "absent" }).pre_text_layer_gate_v1).toBe("rapidocr_raster");
    expect(candidateChoices({ text_layer: "present" }).pre_text_layer_gate_v1).toBe(ABSTAIN);
  });

  it("the raster-all policy needs only the media type; no features abstains", () => {
    expect(candidateChoices({ media_type: "application/pdf" }).pre_raster_all_v1).toBe("rapidocr_raster");
    expect(candidateChoices(null).pre_raster_all_v1).toBe(ABSTAIN);
  });

  it("every id and route fits the database's pattern, and no policy reads anything but the features argument", () => {
    for (const policy of CANDIDATE_POLICIES) {
      expect(policy.id).toMatch(/^[a-z0-9_]{1,64}$/);
      expect(policy.choose.length).toBe(1);
    }
    for (const route of Object.values(candidateChoices({ media_type: "application/pdf", text_layer: "present" }))) expect(route).toMatch(/^[a-z0-9_]{1,64}$/);
  });
});
