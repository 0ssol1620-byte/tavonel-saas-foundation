"use client";

import { useId, useRef, useState } from "react";
import s from "./film-slot.module.css";

/*
  The film's player. The native `controls` attribute is deliberately not used: Chrome puts the media
  element's four shadow controls (play, timeline, mute, fullscreen) in the tab order, and the V34
  keyboard walk (`e2e/support/v34-keyboard.ts`) reads each of them as the same stop on the host, which
  is a keyboard trap by its own rule and offers no focus ring the page can style. So the picture is
  inert, one real button starts and stops it, and the element keeps the things that matter for the film
  slot: nothing is fetched before play (`preload="none"`), no autoplay, no loop, no mute, and the
  English track is attached as the default captions track whenever the file is there.
*/
export function FilmPlayer({
  src, poster, captions, width, height, captionId, label,
}: {
  src: string;
  poster?: string;
  captions?: string;
  width: number;
  height: number;
  captionId: string;
  label: string;
}) {
  const fallback = useId();
  const ref = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);

  const toggle = () => {
    const video = ref.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPlaying(false));
    else video.pause();
  };

  return (
    <div className={s.player}>
      <video
        ref={ref}
        id={`${fallback}-film`}
        className={s.video}
        preload="none"
        playsInline
        poster={poster}
        width={width}
        height={height}
        aria-labelledby={captionId}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      >
        <source src={src} type="video/mp4" />
        {captions ? <track kind="captions" srcLang="en" label="English" src={captions} default /> : null}
      </video>
      <button type="button" className={s.play} onClick={toggle} aria-label={playing ? `${label}: pause` : `${label}: play`}>
        <span className={s.playMark} aria-hidden="true">{playing ? "❙❙" : "▶"}</span>
        {playing ? "Pause" : "Play the film"}
      </button>
    </div>
  );
}
