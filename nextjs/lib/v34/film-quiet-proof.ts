import { existsSync } from "node:fs";
import { join } from "node:path";

/*
  The home film slot ("THE QUIET PROOF"): one product film, shown as a native player as soon as its
  files are in `public/media/`, and as a designed title frame until then. Nothing else changes when
  the files arrive: `quietProofState()` is read at render time, and the home page is dynamic.

  File names (all under `public/media/`, listed in `public/media/README.md`):
  - `mp4`      the film, H.264 + AAC, 16:9, 1920x1080. The only file the player needs.
  - `poster`   a still shown before play. Optional.
  - `captions` English WebVTT, `kind="captions"`. Optional. The site is English only, so there is no
               second language track.

  Server only (it reads the file system). The words of the band are here too, so the guard tests read
  every sentence of it in one place.
*/

export const QUIET_PROOF = {
  title: "THE QUIET PROOF",
  durationSeconds: 72,
  width: 1920,
  height: 1080,
  mp4: "quiet-proof-16x9.mp4",
  poster: "quiet-proof-16x9-poster.jpg",
  captions: "quiet-proof-16x9.en.vtt",
} as const;

/** The public URL of a file in `public/media/`. */
export const quietProofFile = (name: string): string => `/media/${name}`;

const MEDIA_ROOT = join(process.cwd(), "public", "media");

export type QuietProofState = "player" | "poster";

/** `player` only when the film itself exists. The poster and the captions are optional extras. */
export function quietProofState(root: string = MEDIA_ROOT): QuietProofState {
  return existsSync(join(root, QUIET_PROOF.mp4)) ? "player" : "poster";
}

/** Whether a file beside the film exists, for the optional poster and captions. */
export function quietProofHas(name: string, root: string = MEDIA_ROOT): boolean {
  return existsSync(join(root, name));
}

/** "72 seconds", counted from the film's own length. */
export const quietProofDuration = (): string => `${QUIET_PROOF.durationSeconds} seconds`;

/** A retained public page, not a registry route. */
const GUIDE_PATH = "/guide";

export const FILM_COPY = {
  eyebrow: "Product film",
  title: QUIET_PROOF.title,
  lead: "The film shows the compile path from a source file to an answer that cites the page it came from.",
  /** The one line on the title frame, under the title and the duration. */
  frameLine: "A source file, compiled into a cited answer.",
  /** What a screen reader gets for the player. */
  label: "The Quiet Proof, a product film",
  guide: { href: GUIDE_PATH, label: "Read the product guide →" },
} as const;
