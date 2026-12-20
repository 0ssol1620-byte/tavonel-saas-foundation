"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { createAmbientMotion, type AmbientMotion, type AmbientMotionController } from "@/lib/ambient-motion";

/* `click` is what assistive technology sends when it activates a control without a pointer or a key. */
const ACTIVITY = ["pointermove", "pointerdown", "click", "keydown", "focusin", "wheel"] as const;

/**
 * `actRef` is where activity counts; `stageRef` is the box that animates and has to be on screen.
 * `suspended` is true while a modal covers the act, so the loops behind it rest too.
 */
export function useAmbientMotion(
  actRef: RefObject<HTMLElement | null>,
  stageRef: RefObject<HTMLElement | null>,
  suspended = false,
): AmbientMotion {
  const [motion, setMotion] = useState<AmbientMotion>(() => (suspended ? "rest" : "run"));
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const ambientRef = useRef<AmbientMotionController | null>(null);

  useEffect(() => {
    const act = actRef.current;
    const stage = stageRef.current;
    if (!act || !stage) return;
    const ambient = createAmbientMotion(setMotion);
    ambientRef.current = ambient;
    ambient.setSuspended(suspendedRef.current);
    ambient.setPageVisible(document.visibilityState === "visible");
    ambient.wake();

    const onVisibility = () => ambient.setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    for (const type of ACTIVITY) act.addEventListener(type, ambient.wake, { passive: true });

    // Without the observer the stage counts as on screen; the idle window still ends the loops.
    const observer = typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((entries) => ambient.setOnScreen(entries[entries.length - 1].isIntersecting));
    observer?.observe(stage);

    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      for (const type of ACTIVITY) act.removeEventListener(type, ambient.wake);
      ambientRef.current = null;
      ambient.dispose();
    };
  }, [actRef, stageRef]);

  useEffect(() => {
    ambientRef.current?.setSuspended(suspended);
  }, [suspended]);

  return motion;
}
