import Link from "next/link";
import type { Route } from "next";
import { useId } from "react";
import { Section } from "@/components/v34/ui/section";
import {
  FILM_COPY, QUIET_PROOF, quietProofDuration, quietProofFile, quietProofHas, quietProofState,
} from "@/lib/v34/film-quiet-proof";
import s from "./film-slot.module.css";

/**
 * The film band under the home hero. Until `public/media/quiet-proof-16x9.mp4` exists it is a title
 * frame drawn in CSS: the title, the film's length and one line, and a way to the product guide. It
 * is deliberately not a still, a play button or a placeholder for a player. When the file is in, the
 * same band renders a native player: no autoplay, no loop, no muted, nothing fetched before play.
 * The check runs at render time and the home page is dynamic, so the file is picked up as soon as it is deployed.
 */
export function FilmSlot() {
  const id = useId();
  const state = quietProofState();
  const poster = state === "player" && quietProofHas(QUIET_PROOF.poster);
  const captions = state === "player" && quietProofHas(QUIET_PROOF.captions);
  const captionId = `${id}-caption`;
  return (
    <Section surface="green" eyebrow={FILM_COPY.eyebrow} title={FILM_COPY.title} lead={FILM_COPY.lead}>
      <figure className={s.film} data-film-state={state}>
        {state === "player" ? (
          <>
            <video
              className={s.video}
              controls
              preload="none"
              playsInline
              poster={poster ? quietProofFile(QUIET_PROOF.poster) : undefined}
              width={QUIET_PROOF.width}
              height={QUIET_PROOF.height}
              aria-labelledby={captionId}
            >
              <source src={quietProofFile(QUIET_PROOF.mp4)} type="video/mp4" />
              {captions ? <track kind="captions" srcLang="en" label="English" src={quietProofFile(QUIET_PROOF.captions)} default /> : null}
            </video>
            <figcaption id={captionId} className={s.caption}>
              {FILM_COPY.label}, {quietProofDuration()}
            </figcaption>
          </>
        ) : (
          <div className={s.frame}>
            {/* The section heading already names the film; the frame repeats it as a picture, not as a second heading. */}
            <p className={s.frameTitle} aria-hidden="true">{QUIET_PROOF.title}</p>
            <p className={s.frameLength}>{quietProofDuration()}</p>
            <p className={s.frameLine}>{FILM_COPY.frameLine}</p>
          </div>
        )}
      </figure>
      <p className={s.more}>
        <Link className={s.link} href={FILM_COPY.guide.href as Route} prefetch={false}>{FILM_COPY.guide.label}</Link>
      </p>
    </Section>
  );
}
