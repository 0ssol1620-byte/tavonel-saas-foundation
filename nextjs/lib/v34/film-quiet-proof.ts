import { existsSync } from "node:fs";
import { join } from "node:path";

/*
  The home film slot (the Tavonel C1 brand film, v13.9.2, English only): the 28-second muted hero loop
  plays in the hero, and the 89-second film with sound opens from it in a dialog. Nothing else
  changes when a later cut replaces the files: `quietProofState()` is read at render time, and the
  home page is dynamic.

  File names (all under `public/`, listed in `public/media/README.md`):
  - `mp4`      the hero loop, H.264, 16:9, 1920x1080, 28 seconds, no audio, English subtitles burned
               in. Served from `public/media/` at `/media/<name>`; the only file the hero needs.
  - `poster`   a still shown before the loop and while it is paused, 1280x720: the film at 0 s.
               Optional. Kept small on purpose: it is the one image the page preloads at high priority.
  - `film`     the full film, H.264 + AAC, 16:9, 1920x1080, 89 seconds, English narration with the
               English subtitles burned in. Served from `public/film/` at `/film/<name>` as a static
               file under the year-long immutable cache header; it is not traced into the "/"
               serverless bundle (next.config.mjs traces only `public/media/*`).
  Both cuts carry their English subtitles burned in, so the slot attaches no WebVTT track.

  The v12 40-second promo (`tavonel-c1-promo-v12-final.mp4`, `tavonel-c1-promo-v12-poster.jpg`) was
  removed from `public/media/` on 2026-12-26; git history keeps it (it is present at commit `45804fa`).

  Server only (it reads the file system). The words of the band are here too, so the guard tests read
  every sentence of it in one place.
*/

export const QUIET_PROOF = {
  title: "TAVONEL C1",
  /** The hero loop's length, in seconds. */
  durationSeconds: 28,
  /** The full film's length, in seconds. */
  filmSeconds: 89,
  width: 1920,
  height: 1080,
  mp4: "tavonel-hero-loop-v13-9-2-28s-en.mp4",
  poster: "tavonel-hero-loop-v13-9-2-poster.jpg",
  film: "tavonel-brand-film-v13-9-2-en.mp4",
} as const;

/** The public URL of a file in `public/media/`. */
export const quietProofFile = (name: string): string => `/media/${name}`;

/** The public URL of a file in `public/film/`. */
export const quietProofFilm = (name: string): string => `/film/${name}`;

const MEDIA_ROOT = join(process.cwd(), "public", "media");

export type QuietProofState = "player" | "poster";

/** `player` only when the loop itself exists. The poster is an optional extra. */
export function quietProofState(root: string = MEDIA_ROOT): QuietProofState {
  return existsSync(join(root, QUIET_PROOF.mp4)) ? "player" : "poster";
}

/** Whether a file beside the loop exists, for the optional poster. */
export function quietProofHas(name: string, root: string = MEDIA_ROOT): boolean {
  return existsSync(join(root, name));
}

/** "28 seconds", counted from the loop's own length. */
export const quietProofDuration = (): string => `${QUIET_PROOF.durationSeconds} seconds`;

/** "89 seconds", counted from the full film's own length. */
export const quietProofFilmDuration = (): string => `${QUIET_PROOF.filmSeconds} seconds`;

/** A retained public page, not a registry route. */
const GUIDE_PATH = "/guide";

export const FILM_COPY = {
  eyebrow: "Product film",
  title: QUIET_PROOF.title,
  lead: "The film starts with a number quoted from the wrong page and ends where every answer opens to its source.",
  /** The one line on the title frame, under the title and the duration. */
  frameLine: "A source file, compiled into a cited answer.",
  /** What a screen reader gets for the hero loop and the full film. */
  label: "Tavonel C1, a product film",
  /** The control under the loop that opens the full film, and the dialog's own name. */
  filmOpen: "Watch the full film",
  filmLabel: "Tavonel C1, the full brand film",
  guide: { href: GUIDE_PATH, label: "Read the product guide →" },
} as const;
