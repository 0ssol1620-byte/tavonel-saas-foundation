import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FILM_COPY, QUIET_PROOF, quietProofDuration, quietProofFile, quietProofFilm, quietProofFilmDuration, quietProofHas, quietProofState,
} from "./film-quiet-proof";

/* The same style as `guideVideoReady`: a temp directory stands in for `public/media`. */
let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "quiet-proof-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("quietProofState", () => {
  it("is the title frame while the loop file is missing", () => {
    expect(quietProofState(root)).toBe("poster");
  });

  it("stays the title frame when only the poster exists", () => {
    writeFileSync(join(root, QUIET_PROOF.poster), "x");
    expect(quietProofState(root)).toBe("poster");
  });

  it("is the player as soon as the loop exists, with or without the poster", () => {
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
  it("serves the loop and poster from /media and the full film from /film", () => {
    expect(quietProofFile(QUIET_PROOF.mp4)).toBe("/media/tavonel-hero-loop-v13-9-2-28s-en.mp4");
    expect(quietProofFile(QUIET_PROOF.poster)).toBe("/media/tavonel-hero-loop-v13-9-2-poster.jpg");
    expect(quietProofFilm(QUIET_PROOF.film)).toBe("/film/tavonel-brand-film-v13-9-2-en.mp4");
    expect(QUIET_PROOF.width / QUIET_PROOF.height).toBeCloseTo(16 / 9, 5);
  });

  it("counts both duration labels from the constants", () => {
    expect(QUIET_PROOF.durationSeconds).toBe(28);
    expect(quietProofDuration()).toBe("28 seconds");
    expect(QUIET_PROOF.filmSeconds).toBe(89);
    expect(quietProofFilmDuration()).toBe("89 seconds");
  });

  it("is English only, names no superlative and says nothing about a release", () => {
    const text = JSON.stringify(FILM_COPY);
    expect(text).not.toMatch(/[ㄱ-ㆎ가-힣]/);
    expect(text).not.toMatch(/open[- ]source|best|revolution|world-class|coming soon|stay tuned/i);
    expect(FILM_COPY.lead.match(/\./g)).toHaveLength(1);
  });
});

describe("the committed v13.9.2 files", () => {
  const media = join(process.cwd(), "public", "media");
  const films = join(process.cwd(), "public", "film");

  it("keeps the approved 28-second loop and 89-second film byte for byte", () => {
    expect(statSync(join(media, QUIET_PROOF.mp4)).size).toBe(5_547_535);
    expect(statSync(join(films, QUIET_PROOF.film)).size).toBe(57_390_183);
  });

  it("keeps the poster small, because it is the page's one high-priority preload", () => {
    const bytes = statSync(join(media, QUIET_PROOF.poster)).size;
    expect(bytes).toBeGreaterThan(1_000);
    expect(bytes).toBeLessThan(140_000);
  });

  it("keeps the full film out of public/media, which is traced into the serverless function", () => {
    expect(existsSync(join(media, QUIET_PROOF.film))).toBe(false);
  });

  it("no longer ships the v12 40-second promo in public/media", () => {
    expect(existsSync(join(media, "tavonel-c1-promo-v12-final.mp4"))).toBe(false);
    expect(existsSync(join(media, "tavonel-c1-promo-v12-poster.jpg"))).toBe(false);
  });
});
