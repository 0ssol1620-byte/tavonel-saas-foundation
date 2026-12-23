import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FILM_COPY, QUIET_PROOF, quietProofDuration, quietProofFile, quietProofHas, quietProofState } from "./film-quiet-proof";

/* The same style as `guideVideoReady`: a temp directory stands in for `public/media`. */
let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "quiet-proof-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("quietProofState", () => {
  it("is the poster frame while the film file is missing", () => {
    expect(quietProofState(root)).toBe("poster");
  });

  it("stays the poster frame when only the poster exists", () => {
    writeFileSync(join(root, QUIET_PROOF.poster), "x");
    expect(quietProofState(root)).toBe("poster");
  });

  it("is the player as soon as the film exists, with or without the poster", () => {
    writeFileSync(join(root, QUIET_PROOF.mp4), "x");
    expect(quietProofState(root)).toBe("player");
    expect(quietProofHas(QUIET_PROOF.poster, root)).toBe(false);
    writeFileSync(join(root, QUIET_PROOF.poster), "x");
    expect(quietProofHas(QUIET_PROOF.poster, root)).toBe(true);
  });

  it("reads the repository's own public/media by default", () => {
    expect(["player", "poster"]).toContain(quietProofState());
  });
});

describe("the film's constants and words", () => {
  it("serves every file from /media", () => {
    expect(quietProofFile(QUIET_PROOF.mp4)).toBe("/media/tavonel-c1-promo-v12-final.mp4");
    expect(quietProofFile(QUIET_PROOF.poster)).toBe("/media/tavonel-c1-promo-v12-poster.jpg");
    expect(QUIET_PROOF.width / QUIET_PROOF.height).toBeCloseTo(16 / 9, 5);
  });

  it("counts the duration label from the constant", () => {
    expect(QUIET_PROOF.durationSeconds).toBe(40);
    expect(quietProofDuration()).toBe("40 seconds");
  });

  it("is English only, names no superlative and says nothing about a release", () => {
    const text = JSON.stringify(FILM_COPY);
    expect(text).not.toMatch(/[ㄱ-ㆎ가-힣]/);
    expect(text).not.toMatch(/open[- ]source|best|revolution|world-class|coming soon|stay tuned/i);
    expect(FILM_COPY.lead.match(/\./g)).toHaveLength(1);
  });
});
