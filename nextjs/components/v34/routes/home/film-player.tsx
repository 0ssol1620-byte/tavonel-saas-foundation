"use client";

import { useCallback, useEffect, useId, useRef, type MouseEvent } from "react";
import s from "./film-slot.module.css";

/*
  The hero loop and the full film (v13.9.2, English only, subtitles burned in).

  The loop plays muted on load, on repeat, only while the visitor has not asked for reduced motion.
  The <video> ships without the `autoplay` attribute: the effect starts it when
  `prefers-reduced-motion: no-preference`, so with no script, or under reduce, the poster is what
  shows and no video bytes are fetched. The native `controls` attribute stays off the loop: Chrome
  puts the media element's four shadow controls in the tab order, which the V34 keyboard walk reads
  as one stop repeated on the host, a trap by its own rule. The loop is not something to scrub.

  The full film (89 seconds, with narration) is the only place sound plays. Its button opens a native
  <dialog> as a modal: the dialog keeps focus inside it, Escape closes it, and the film is started by
  the click that opened it, so the browser's autoplay policy allows the sound. Closing pauses the
  film, rewinds it, and resumes the loop. Native controls are shown inside the dialog, where the
  page's own tab order is out of play.
*/

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

export function FilmPlayer({
  src, poster, film, width, height, captionId, label, filmLabel, filmOpenLabel, filmDurationLabel,
}: {
  /** The 28-second muted hero loop. */
  src: string;
  poster?: string;
  /** The 89-second full film. Absent: no watch control and no dialog. */
  film?: string;
  width: number;
  height: number;
  captionId: string;
  label: string;
  filmLabel: string;
  filmOpenLabel: string;
  filmDurationLabel?: string;
}) {
  const id = useId();
  const dialogId = `${id}-full`;
  const dialogTitleId = `${id}-full-title`;
  const loopRef = useRef<HTMLVideoElement | null>(null);
  const filmRef = useRef<HTMLVideoElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  /** The loop runs only when motion is allowed and the full film is not open. */
  const syncLoop = useCallback(() => {
    const loop = loopRef.current;
    if (!loop) return;
    const reduce = window.matchMedia(REDUCED_MOTION).matches;
    const filmOpen = dialogRef.current?.open ?? false;
    if (reduce || filmOpen) { loop.pause(); return; }
    if (loop.paused) void loop.play().catch(() => undefined);
  }, []);

  useEffect(() => {
    const loop = loopRef.current;
    // React does not carry `muted` into the server HTML; the property is set before the first play().
    if (loop) loop.muted = true;
    syncLoop();
    const query = window.matchMedia(REDUCED_MOTION);
    query.addEventListener("change", syncLoop);
    return () => query.removeEventListener("change", syncLoop);
  }, [syncLoop]);

  const openFilm = () => {
    const dialog = dialogRef.current;
    const player = filmRef.current;
    if (!dialog || !player) return;
    loopRef.current?.pause();
    if (!dialog.open) dialog.showModal();
    player.currentTime = 0;
    void player.play().catch(() => undefined);
  };

  const closeFilm = () => dialogRef.current?.close();

  /** Escape and Close both land here through the dialog's own close event. */
  const onDialogClose = () => {
    const player = filmRef.current;
    if (player) { player.pause(); player.currentTime = 0; }
    syncLoop();
  };

  /** A click on the dialog box itself (not its content) is a click on the backdrop. */
  const onDialogClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === dialogRef.current) closeFilm();
  };

  return (
    <div className={s.player}>
      <video
        ref={loopRef}
        className={s.video}
        muted
        loop
        playsInline
        preload="none"
        poster={poster}
        width={width}
        height={height}
        aria-labelledby={captionId}
        data-hero-loop=""
      >
        <source src={src} type="video/mp4" />
      </video>
      {film ? (
        <>
          <div className={s.controls}>
            <button type="button" className={s.play} onClick={openFilm} aria-haspopup="dialog" aria-controls={dialogId}>
              <span className={s.playMark} aria-hidden="true">▶</span>
              {filmOpenLabel}
              {filmDurationLabel ? <span className={s.playLength}>{filmDurationLabel}</span> : null}
            </button>
          </div>
          <dialog
            ref={dialogRef}
            id={dialogId}
            className={s.dialog}
            aria-labelledby={dialogTitleId}
            onClose={onDialogClose}
            onClick={onDialogClick}
          >
            <div className={s.dialogBar}>
              <p id={dialogTitleId} className={s.dialogTitle}>{filmLabel}</p>
              <button type="button" className={s.dialogClose} onClick={closeFilm} aria-label={`Close: ${label}`}>Close</button>
            </div>
            <video
              ref={filmRef}
              className={s.dialogVideo}
              controls
              preload="none"
              playsInline
              poster={poster}
              width={width}
              height={height}
              data-full-film=""
            >
              <source src={film} type="video/mp4" />
            </video>
          </dialog>
        </>
      ) : null}
    </div>
  );
}
