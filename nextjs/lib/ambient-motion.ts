/*
  When the World act's decorative loops may run.

  The globe drift, the relation packets and the edge packets are CSS animations that repaint on
  every frame they play, for as long as they play. They carry no information, so they play only
  while someone can be watching: the atlas is on screen, the tab is visible, no modal covers the
  stage, and the reader has done something in the act within the last `AMBIENT_IDLE_MS`. Five
  seconds is also the WCAG 2.2.2 threshold.

  "rest" is applied as `animation-play-state: paused`, so a loop holds its frame and resumes there
  rather than snapping back to its first frame.
*/

export const AMBIENT_IDLE_MS = 5_000;

export type AmbientMotion = "run" | "rest";

export type AmbientMotionController = {
  wake: () => void;
  setOnScreen: (value: boolean) => void;
  setPageVisible: (value: boolean) => void;
  setSuspended: (value: boolean) => void;
  dispose: () => void;
};

export function createAmbientMotion(
  onChange: (motion: AmbientMotion) => void,
  idleMs = AMBIENT_IDLE_MS,
): AmbientMotionController {
  let onScreen = true;
  let pageVisible = true;
  let suspended = false;
  let idle = false;
  let motion: AmbientMotion = "run";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const publish = () => {
    const next: AmbientMotion = !suspended && onScreen && pageVisible && !idle ? "run" : "rest";
    if (next === motion) return;
    motion = next;
    onChange(next);
  };

  /* A fresh idle window. None is kept while the act cannot be seen, so nothing is left to fire. */
  const wake = () => {
    clearTimeout(timer);
    timer = undefined;
    idle = false;
    if (!suspended && onScreen && pageVisible) {
      timer = setTimeout(() => {
        timer = undefined;
        idle = true;
        publish();
      }, idleMs);
    }
    publish();
  };

  return {
    wake,
    setOnScreen(value: boolean) {
      if (value === onScreen) return;
      onScreen = value;
      wake();
    },
    setPageVisible(value: boolean) {
      if (value === pageVisible) return;
      pageVisible = value;
      wake();
    },
    setSuspended(value: boolean) {
      if (value === suspended) return;
      suspended = value;
      wake();
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
