import { useId } from "react";
import { preload } from "react-dom";
import { FILM_COPY, QUIET_PROOF } from "@/lib/v34/film-quiet-proof";
import { FilmPlayer } from "./film-player";
import s from "./film-slot.module.css";

/**
 * The home hero's film: the page's main picture. It takes the files it should play and draws no
 * conclusion of its own, so a new film replaces the current one by changing the constants in
 * `lib/v34/film-quiet-proof.ts`, nothing here. With a `src` it is a native player on its poster: no
 * autoplay, no loop, nothing fetched before play (the promo is 12 MB; a muted preview loop needs its
 * own short clip first, which does not exist yet). Without a `src` it is a title frame drawn in CSS:
 * the title, the film's length and one line. It is deliberately not a still, a play button or a
 * placeholder for a player. The ground is the dark palette (--v34-d-*), whatever surface the page
 * sits on.
 */
export function FilmSlot({ src, poster, captions, durationLabel }: {
  /** The film. Absent: the slot is the title frame. */
  src?: string;
  /** A still shown before play. Fetched with the page, so it is the one image fetched at high priority. */
  poster?: string;
  /** English WebVTT, attached as the default captions track. Absent when the film's subtitles are burned in. */
  captions?: string;
  /** "40 seconds", counted from the film's own length. */
  durationLabel: string;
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
            captions={captions}
            width={QUIET_PROOF.width}
            height={QUIET_PROOF.height}
            captionId={captionId}
            label={FILM_COPY.label}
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
