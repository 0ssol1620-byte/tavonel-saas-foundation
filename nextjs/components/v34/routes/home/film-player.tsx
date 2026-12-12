"use client";

import { useEffect, useId, useRef, useState } from "react";
import s from "./film-slot.module.css";

/*
  The film's player. The native `controls` attribute is deliberately not used on the page: Chrome puts
  the media element's four shadow controls (play, timeline, mute, fullscreen) in the tab order, and the
  V34 keyboard walk (`e2e/support/v34-keyboard.ts`) reads each of them as the same stop on the host,
  which is a keyboard trap by its own rule and offers no focus ring the page can style. So the picture
  is inert, two real buttons start/stop it and take it full screen, and the element keeps the things
  that matter for the film slot: nothing is fetched before play (`preload="none"`), no autoplay, no
  loop, no mute (a click is the visitor asking for sound), and the English track is attached as the
  default captions track whenever the file is there. Full screen is where the native controls belong:
  while the element is the fullscreen element it shows them (scrub, volume, exit), and the page's tab
  order is not in play.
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

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const sync = () => { video.controls = document.fullscreenElement === video; };
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  const toggle = () => {
    const video = ref.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPlaying(false));
    else video.pause();
  };

  const fullscreen = () => {
    const video = ref.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (!video) return;
    // iOS Safari has no element fullscreen for a <video>; its own player is the fullscreen there.
    if (video.requestFullscreen) { void video.requestFullscreen().catch(() => undefined); return; }
    // webkitEnterFullscreen throws InvalidStateError while nothing is loaded (readyState 0), and `preload="none"`
    // means nothing is loaded before play: a visitor who taps Full screen first must start the film, then enter.
    const enter = () => { try { video.webkitEnterFullscreen?.(); } catch { /* still not ready: the film keeps playing inline */ } };
    if (video.readyState >= 1) enter();
    else void video.play().then(enter, () => undefined);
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
      <div className={s.controls}>
        <button type="button" className={s.play} onClick={toggle} aria-label={playing ? `Pause: ${label}` : `Play the film: ${label}`}>
          <span className={s.playMark} aria-hidden="true">{playing ? "❙❙" : "▶"}</span>
          {playing ? "Pause" : "Play the film"}
        </button>
        <button type="button" className={s.play} onClick={fullscreen} aria-label={`Full screen: ${label}`}>
          Full screen
        </button>
      </div>
    </div>
  );
}
