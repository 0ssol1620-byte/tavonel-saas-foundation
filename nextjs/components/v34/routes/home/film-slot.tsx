import { useId } from "react";
import { preload } from "react-dom";
import { FILM_COPY, QUIET_PROOF } from "@/lib/v34/film-quiet-proof";
import { FilmPlayer } from "./film-player";
import s from "./film-slot.module.css";

/**
 * The home hero's film: the page's main picture. It takes the files it should play and draws no
 * conclusion of its own, so a new film replaces the current one by changing the constants in
 * `lib/v34/film-quiet-proof.ts`, nothing here. With a `src` it is the 28-second muted loop on its
 * poster, started by the player only when the visitor allows motion, with one control that opens
 * the 89-second film in a dialog. Without a `src` it is a title frame drawn in CSS: the title, the
 * loop's length and one line. It is deliberately not a still, a play button or a placeholder for a
 * player. The ground is the dark palette (--v34-d-*), whatever surface the page sits on.
 */
export function FilmSlot({ src, poster, film, durationLabel, filmDurationLabel }: {
  /** The 28-second muted loop. Absent: the slot is the title frame. */
  src?: string;
  /** A still shown before the loop and while it is paused. Fetched with the page, so it is the one image fetched at high priority. */
  poster?: string;
  /** The 89-second full film, opened in a dialog. Absent: no watch control. */
  film?: string;
  /** "28 seconds", counted from the loop's own length. */
  durationLabel: string;
  /** "89 seconds", counted from the full film's own length. */
  filmDurationLabel?: string;
}) {
  const id = useId();
  const captionId = `${id}-caption`;
  if (src && poster) preload(poster, { as: "image", fetchPriority: "high" });
  return (
    <figure className={s.film} data-film-state={src ? "player" : "poster"}>
      {src ? (
        <>
          <FilmPlayer
            src={src}
            poster={poster}
            film={film}
            width={QUIET_PROOF.width}
            height={QUIET_PROOF.height}
            captionId={captionId}
            label={FILM_COPY.label}
            filmLabel={FILM_COPY.filmLabel}
            filmOpenLabel={FILM_COPY.filmOpen}
            filmDurationLabel={filmDurationLabel}
          />
          <figcaption id={captionId} className={s.caption}>
            {FILM_COPY.label}, {durationLabel}
          </figcaption>
        </>
      ) : (
        <div className={s.frame}>
          {/* The hero's own h1 leads the page; the frame names the film as a picture, with the same words as the text under it. */}
          <p className={s.frameTitle}>{QUIET_PROOF.title}</p>
          <p className={s.frameLength}>{durationLabel}</p>
          <p className={s.frameLine}>{FILM_COPY.frameLine}</p>
        </div>
      )}
    </figure>
  );
}
