import { existsSync } from "node:fs";
import { join } from "node:path";

/*
  The home film slot (the 40-second Tavonel C1 promo): one product film, shown as a native player as
  soon as its files are in `public/media/`, and as a designed title frame until then. Nothing else
  changes when the files arrive: `quietProofState()` is read at render time, and the home page is
  dynamic.

  File names (all under `public/media/`, listed in `public/media/README.md`):
  - `mp4`      the film, H.264 + AAC, 16:9, 1280x720, 40 seconds. The only file the player needs.
  - `poster`   a still shown before play, 1280x720: the film at 1.5 s. Optional.
  The film carries its English subtitles burned in, so it has no separate WebVTT track.

  The earlier 72-second "THE QUIET PROOF" cut (`quiet-proof-16x9.*`) stays in `public/media/` as an
  archive; the home slot no longer plays it. Its build record is
  `docs/FILM_QUIET_PROOF_BUILD_2026-12-11.md`.

  Server only (it reads the file system). The words of the band are here too, so the guard tests read
  every sentence of it in one place.
*/

export const QUIET_PROOF = {
  title: "TAVONEL C1",
  durationSeconds: 40,
  width: 1280,
  height: 720,
  mp4: "tavonel-c1-promo-v12-final.mp4",
  poster: "tavonel-c1-promo-v12-poster.jpg",
} as const;

/** The public URL of a file in `public/media/`. */
export const quietProofFile = (name: string): string => `/media/${name}`;

const MEDIA_ROOT = join(process.cwd(), "public", "media");

export type QuietProofState = "player" | "poster";

/** `player` only when the film itself exists. The poster is an optional extra. */
export function quietProofState(root: string = MEDIA_ROOT): QuietProofState {
  return existsSync(join(root, QUIET_PROOF.mp4)) ? "player" : "poster";
}

/** Whether a file beside the film exists, for the optional poster. */
export function quietProofHas(name: string, root: string = MEDIA_ROOT): boolean {
  return existsSync(join(root, name));
}

/** "40 seconds", counted from the film's own length. */
export const quietProofDuration = (): string => `${QUIET_PROOF.durationSeconds} seconds`;

/** A retained public page, not a registry route. */
const GUIDE_PATH = "/guide";

export const FILM_COPY = {
  eyebrow: "Product film",
  title: QUIET_PROOF.title,
  lead: "The film follows one figure from a conflicting draft to the page that cites it.",
  /** The one line on the title frame, under the title and the duration. */
  frameLine: "A source file, compiled into a cited answer.",
  /** What a screen reader gets for the player. */
  label: "Tavonel C1, a product film",
  guide: { href: GUIDE_PATH, label: "Read the product guide →" },
} as const;
