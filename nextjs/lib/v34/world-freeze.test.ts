import { describe, expect, it } from "vitest";
import { DEFAULT_CAMERA } from "./world-geometry";
import { NO_FORCE, freezeSeedLabel, frozenCamera, parseWorldForce } from "./world-freeze";

describe("world force tokens", () => {
  it("reads no force from an empty, null or whitespace query", () => {
    expect(parseWorldForce("")).toEqual(NO_FORCE);
    expect(parseWorldForce(null)).toEqual(NO_FORCE);
    expect(parseWorldForce("   ")).toEqual(NO_FORCE);
  });

  it("keeps the two renderer switches it already had", () => {
    expect(parseWorldForce("no-webgl")).toMatchObject({ noWebgl: true, no2d: false, freeze: false, label: "no-webgl" });
    expect(parseWorldForce("no-2d")).toMatchObject({ noWebgl: false, no2d: true, label: "no-2d" });
    expect(parseWorldForce(" no-webgl , no-2d ").label).toBe("no-webgl,no-2d");
  });

  it("reads freeze and an integer seed, in either order", () => {
    expect(parseWorldForce("freeze,seed=42")).toMatchObject({ freeze: true, seed: 42, label: "freeze,seed=42" });
    expect(parseWorldForce("seed=42,freeze")).toMatchObject({ freeze: true, seed: 42, label: "freeze,seed=42" });
    expect(parseWorldForce("seed=42")).toMatchObject({ freeze: false, seed: 42, label: "seed=42" });
    expect(parseWorldForce("freeze")).toMatchObject({ freeze: true, seed: null, label: "freeze" });
  });

  it("treats seed 0 as a seed, not as no seed", () => {
    expect(parseWorldForce("freeze,seed=0")).toMatchObject({ freeze: true, seed: 0, label: "freeze,seed=0" });
  });

  it("ignores tokens it does not know rather than guessing", () => {
    expect(parseWorldForce("frozen,nope,seed=abc")).toEqual(NO_FORCE);
  });

  it("writes a freeze seed only when the page is frozen", () => {
    expect(freezeSeedLabel(parseWorldForce("freeze"))).toBe("0");
    expect(freezeSeedLabel(parseWorldForce("freeze,seed=9"))).toBe("9");
    expect(freezeSeedLabel(parseWorldForce("no-webgl"))).toBeUndefined();
  });
});

describe("frozen camera", () => {
  it("draws the default view at seed 0", () => {
    expect(frozenCamera(0)).toEqual({ ...DEFAULT_CAMERA });
  });

  it("returns the same camera every time for the same seed", () => {
    expect(frozenCamera(7)).toEqual(frozenCamera(7));
  });

  it("moves the camera for a different seed, inside the interactive limits", () => {
    const seven = frozenCamera(7);
    expect(seven).not.toEqual(frozenCamera(8));
    expect(seven.yaw).toBeGreaterThanOrEqual(-Math.PI * 2);
    expect(Math.abs(seven.yaw - DEFAULT_CAMERA.yaw)).toBeLessThanOrEqual(0.61);
    expect(Math.abs(seven.pitch - DEFAULT_CAMERA.pitch)).toBeLessThanOrEqual(0.11);
    expect(Math.abs(seven.distance - DEFAULT_CAMERA.distance)).toBeLessThanOrEqual(0.41);
  });
});

describe("cinematic tokens", () => {
  it("reads `cinematic` as a replay and leaves the rest of the state alone", () => {
    expect(parseWorldForce("cinematic")).toMatchObject({ cinematic: true, freeze: false, at: null, label: "cinematic" });
  });

  it("reads `at=<seconds>` as one frozen frame of the cinematic", () => {
    expect(parseWorldForce("cinematic,at=3.0")).toMatchObject({ cinematic: true, freeze: true, at: 3, label: "freeze,cinematic,at=3" });
    expect(parseWorldForce("at=0")).toMatchObject({ cinematic: true, freeze: true, at: 0 });
    expect(parseWorldForce("at=9.2")).toMatchObject({ at: 9.2 });
  });

  it("does not mistake a malformed time for one", () => {
    expect(parseWorldForce("at=abc,at=-1,at=")).toEqual(NO_FORCE);
  });
});
