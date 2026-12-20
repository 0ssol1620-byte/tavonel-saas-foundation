import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AMBIENT_IDLE_MS, createAmbientMotion, type AmbientMotion } from "./ambient-motion";

describe("ambient motion in the World act", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const start = () => {
    const seen: AmbientMotion[] = [];
    const motion = createAmbientMotion((next) => seen.push(next));
    motion.wake();
    return { motion, seen };
  };

  it("rests after the idle window and stays at rest", () => {
    const { seen } = start();
    vi.advanceTimersByTime(AMBIENT_IDLE_MS - 1);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(["rest"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs again on activity, with a whole new window", () => {
    const { motion, seen } = start();
    vi.advanceTimersByTime(AMBIENT_IDLE_MS);
    motion.wake();
    expect(seen).toEqual(["rest", "run"]);
    vi.advanceTimersByTime(AMBIENT_IDLE_MS - 1);
    motion.wake();
    vi.advanceTimersByTime(AMBIENT_IDLE_MS - 1);
    expect(seen).toEqual(["rest", "run"]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(["rest", "run", "rest"]);
  });

  it.each(["setOnScreen", "setPageVisible"] as const)("%s(false) rests at once, ignores activity, and resumes on return", (setter) => {
    const { motion, seen } = start();
    motion[setter](false);
    expect(seen).toEqual(["rest"]);
    motion.wake();
    expect(seen).toEqual(["rest"]);
    expect(vi.getTimerCount()).toBe(0);
    motion[setter](true);
    expect(seen).toEqual(["rest", "run"]);
    vi.advanceTimersByTime(AMBIENT_IDLE_MS);
    expect(seen).toEqual(["rest", "run", "rest"]);
  });

  it("waits for both the screen and the tab", () => {
    const { motion, seen } = start();
    motion.setOnScreen(false);
    motion.setPageVisible(false);
    motion.setOnScreen(true);
    expect(seen).toEqual(["rest"]);
    motion.setPageVisible(true);
    expect(seen).toEqual(["rest", "run"]);
  });

  it("rests behind a modal, ignores activity there, and resumes with a whole window when it closes", () => {
    const { motion, seen } = start();
    vi.advanceTimersByTime(AMBIENT_IDLE_MS - 1);
    motion.setSuspended(true);
    expect(seen).toEqual(["rest"]);
    expect(vi.getTimerCount()).toBe(0);
    motion.wake();
    expect(seen).toEqual(["rest"]);
    vi.advanceTimersByTime(AMBIENT_IDLE_MS * 2);
    expect(seen).toEqual(["rest"]);
    motion.setSuspended(false);
    expect(seen).toEqual(["rest", "run"]);
    vi.advanceTimersByTime(AMBIENT_IDLE_MS - 1);
    expect(seen).toEqual(["rest", "run"]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(["rest", "run", "rest"]);
  });

  it("starts at rest when it is mounted behind a modal", () => {
    const seen: AmbientMotion[] = [];
    const motion = createAmbientMotion((next) => seen.push(next));
    motion.setSuspended(true);
    motion.wake();
    expect(seen).toEqual(["rest"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind", () => {
    const { motion, seen } = start();
    motion.dispose();
    vi.advanceTimersByTime(AMBIENT_IDLE_MS * 2);
    expect(seen).toEqual([]);
  });
});

describe("the World act wires the ambient guard", () => {
  const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
  const rule = (css: string, selector: string) => {
    const index = css.indexOf(selector);
    return index < 0 ? "" : css.slice(index, css.indexOf("}", index));
  };

  it("pauses the globe, relation packets and edge packets through animation-play-state", () => {
    const stage = read("../components/explore/explore-stage.module.css");
    expect(rule(stage, ".worldAct[data-ambient=\"rest\"] .globeDrift")).toContain("animation-play-state: paused");
    expect(rule(stage, ".worldAct[data-ambient=\"rest\"] .packetPulse")).toContain("animation-play-state: paused");
    const field = read("../components/world-visual/world-visual.module.css");
    expect(rule(field, ".field[data-ambient=\"rest\"] .edgePacket")).toContain("animation-play-state: paused");
  });

  it("reads visibility, on-screen state and modals", () => {
    const hook = read("../components/explore/use-ambient-motion.ts");
    for (const stop of ["visibilitychange", "IntersectionObserver", "setSuspended", "pointermove", "wheel"]) {
      expect(hook, `the hook stopped reading ${stop}`).toContain(stop);
    }
    const act = read("../components/explore/world-act.tsx");
    expect(act).toContain("useAmbientMotion(");
    expect(act).toContain("data-ambient={ambient}");
    expect(act).toContain("ambient={resting ? \"rest\" : \"run\"}");
    const stage = read("../components/explore/explore-stage.tsx");
    expect(stage).toContain('obscured={act === "ask" || mcpOpen || drawerOpen}');
  });
});
