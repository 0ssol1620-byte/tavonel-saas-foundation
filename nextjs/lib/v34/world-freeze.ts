/*
  The deterministic freeze the visual-regression harness needs, and the only place the `?v34-world=` tokens are read.

  Two jobs, one module:

  1. Parse the force switches once. Tokens are comma separated, read from the query string and, failing that, from
     localStorage (`v34-world`), exactly as the island always has. `no-webgl` and `no-2d` force a renderer down;
     `freeze` stops ambient motion and pins the camera; `seed=<integer>` chooses which pinned camera.

  2. Turn a seed into a camera without a random number generator whose sequence could change. `frozenCamera` is a
     pure function of its seed inside the same limits the interactive camera uses, so two runs of the same page at
     the same seed draw the same frame — which is what a screenshot diff compares.

  A frozen frame is the state the island draws with no time in it: no drift, no focus cycle, no hover. Later PRs add
  their motion on top of `freeze` being off; nothing here grows a second meaning.
*/

import { DEFAULT_CAMERA, clampCamera } from "./world-geometry";
import type { Camera } from "./world-geometry";

export type WorldForceState = {
  readonly noWebgl: boolean;
  readonly no2d: boolean;
  readonly freeze: boolean;
  /** Present only when the query named one; `0` is a seed like any other. */
  readonly seed: number | null;
  /** Play the hero cinematic even if this tab already has (the session key would otherwise show the settled frame). */
  readonly cinematic: boolean;
  /** Seconds into this device's playback to draw one still frame of, with no time in it (`at=3.0`); implies `freeze` and `cinematic`. */
  readonly at: number | null;
  /** The tokens that took effect, comma separated, for the `data-forced` attribute. */
  readonly label: string;
};

export const NO_FORCE: WorldForceState = Object.freeze({ noWebgl: false, no2d: false, freeze: false, seed: null, cinematic: false, at: null, label: "" });

const SEED = /^(?:seed=)?(-?\d{1,9})$/;
const AT = /^at=(\d{1,2}(?:\.\d{1,3})?)$/;

export function parseWorldForce(raw: string | null | undefined): WorldForceState {
  const tokens = (raw ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return NO_FORCE;
  const noWebgl = tokens.includes("no-webgl");
  const no2d = tokens.includes("no-2d");
  const at = tokens.map((token) => AT.exec(token)).find(Boolean);
  const atSeconds = at ? Number(at[1]) : null;
  const cinematic = tokens.includes("cinematic") || atSeconds !== null;
  // A frame "at" a time is a frozen frame: no drift, no cycle, no hover, one draw.
  const freeze = tokens.includes("freeze") || atSeconds !== null;
  let seed: number | null = null;
  for (const token of tokens) {
    const match = SEED.exec(token);
    if (match) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value)) seed = value;
      break;
    }
  }
  const label = [noWebgl ? "no-webgl" : "", no2d ? "no-2d" : "", freeze ? "freeze" : "", seed === null ? "" : `seed=${seed}`, cinematic ? "cinematic" : "", atSeconds === null ? "" : `at=${atSeconds}`]
    .filter(Boolean)
    .join(",");
  return Object.freeze({ noWebgl, no2d, freeze, seed, cinematic, at: atSeconds, label });
}

/** mulberry32: four lines, no dependency, and the same sequence on every engine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A camera that depends on nothing but its seed: the default view moved by at most ±0.6 rad of yaw, ±0.1 of pitch
 * and ±0.4 of distance, then clamped by the same rules the drag handler uses. Seed 0 is the default view itself,
 * so a diff against the unforced page starts at zero.
 */
export function frozenCamera(seed: number): Camera {
  if (!Number.isFinite(seed) || seed === 0) return { ...DEFAULT_CAMERA };
  const next = random(Math.trunc(seed));
  const yaw = DEFAULT_CAMERA.yaw + (next() - 0.5) * 1.2;
  const pitch = DEFAULT_CAMERA.pitch + (next() - 0.5) * 0.2;
  const distance = DEFAULT_CAMERA.distance + (next() - 0.5) * 0.8;
  return clampCamera({ yaw, pitch, distance });
}

/** What the island writes to `data-freeze-seed`; absent when the page is not frozen. */
export const freezeSeedLabel = (force: WorldForceState): string | undefined => (force.freeze ? String(force.seed ?? 0) : undefined);

