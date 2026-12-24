import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  The film in the home hero (dark-theme stage 1) and the four-step pipeline under the walkthrough.
  Server renders plus source checks. The film's two states are driven by mocking the file check, so
  no real media file has to exist.
*/

const media = vi.hoisted(() => ({ state: "poster" as "poster" | "player", poster: false, captions: false }));

vi.mock("@/lib/v34/film-quiet-proof", async (original) => {
  const actual = await original<typeof import("@/lib/v34/film-quiet-proof")>();
  return {
    ...actual,
    quietProofState: () => media.state,
    quietProofHas: (name: string) => (name.endsWith(".vtt") ? media.captions : media.poster),
  };
});

import { FilmSlot } from "@/components/v34/routes/home/film-slot";
import { Pipeline } from "@/components/v34/routes/home/pipeline";
import { HomeBody } from "@/components/v34/routes/home/home";
import { QUIET_PROOF } from "@/lib/v34/film-quiet-proof";
import {
  PIPELINE_CTA, PIPELINE_DESTINATIONS, PIPELINE_SECTION, PIPELINE_STEPS, PIPELINE_STEP_IDS,
} from "@/lib/v34/pipeline";
import { v34RouteByPath } from "./routes";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

beforeEach(() => { media.state = "poster"; media.poster = false; media.captions = false; });

const FILES = {
  src: "/media/tavonel-c1-promo-v12-final.mp4",
  poster: "/media/tavonel-c1-promo-v12-poster.jpg",
  durationLabel: "40 seconds",
};
/* FilmSlot still takes an optional English track; the home film's subtitles are burned in, so home.tsx passes none. */
const CAPTIONS = "/media/example.en.vtt";

describe("film slot, no film yet", () => {
  const html = () => renderToStaticMarkup(createElement(FilmSlot, { durationLabel: FILES.durationLabel }));

  it("is a title frame: the title, the length and one line", () => {
    const out = html();
    expect(out).toContain('data-film-state="poster"');
    expect(out).toContain(QUIET_PROOF.title);
    expect(out).toContain(FILES.durationLabel);
  });

  it("is not a broken player: no video, no image, no play control and no placeholder text", () => {
    const out = html();
    expect(out).not.toMatch(/<video|<img|<source|<track|<button/);
    expect(out).not.toMatch(/\bplay\b|coming soon|stay tuned|not available/i);
  });

  it("brings no heading of its own: the hero's h1 leads the page", () => {
    expect(html()).not.toMatch(/<h[1-6]\b/);
  });
});

describe("film slot, film in place", () => {
  const html = (extra: Partial<typeof FILES & { captions: string }> = {}) =>
    renderToStaticMarkup(createElement(FilmSlot, { src: FILES.src, durationLabel: FILES.durationLabel, ...extra }));

  it("is a player with two named controls, no autoplay, loop or muted, and loads nothing before play", () => {
    const out = html();
    expect(out).toContain('data-film-state="player"');
    const tag = out.match(/<video\b[^>]*>/)![0];
    // The native `controls` chrome is not used on the page: its four shadow controls are four tab stops on one
    // host, which the V34 keyboard walk reads as a trap. Two real buttons start the film and take it full screen.
    expect(tag).not.toMatch(/\bcontrols\b/);
    expect(out).toMatch(/<button[^>]*aria-label="Play the film: [^"]*"[^>]*>/);
    expect(out).toMatch(/<button[^>]*aria-label="Full screen: [^"]*"[^>]*>/);
    expect(out.match(/<button\b/g)).toHaveLength(2);
    expect(out).toContain("Play the film");
    expect(tag).toContain('preload="none"');
    expect(tag).toContain("playsInline");
    expect(tag).toContain(`width="${QUIET_PROOF.width}"`);
    expect(tag).toContain(`height="${QUIET_PROOF.height}"`);
    expect(tag).toMatch(/aria-labelledby="[^"]+"/);
    expect(tag).not.toMatch(/autoplay|loop|muted/i);
    expect(out).toContain(`<source src="${FILES.src}" type="video/mp4"/>`);
    const label = tag.match(/aria-labelledby="([^"]+)"/)![1]!;
    expect(out).toContain(`id="${label}"`);
  });

  it("names the film in its caption, with its length", () => {
    expect(html()).toMatch(/<figcaption[^>]*>Tavonel C1, a product film, (?:<!-- -->)?40 seconds/);
  });

  it("adds the poster only when given one, and the English track only when given captions", () => {
    let out = html();
    expect(out).not.toContain("poster=");
    expect(out).not.toContain("<track");
    out = html({ poster: FILES.poster, captions: CAPTIONS });
    expect(out).toContain(`poster="${FILES.poster}"`);
    const track = out.match(/<track\b[^>]*>/)![0];
    expect(track).toContain('kind="captions"');
    expect(track).toContain('srcLang="en"');
    expect(track).toContain('label="English"');
    expect(track).toContain("default");
    expect(track).toContain(`src="${CAPTIONS}"`);
    expect(out).not.toMatch(/srcLang="(?!en")/);
  });

  it("carries the poster as the page's one high-priority preload, and never without a film", () => {
    expect(html({ poster: FILES.poster })).toMatch(/<link[^>]*rel="preload"[^>]*as="image"[^>]*>/);
    expect(html()).not.toMatch(/rel="preload"/);
  });
});

describe("the film in the home hero", () => {
  const render = () => renderToStaticMarkup(createElement(HomeBody));

  it("is the hero's art: after the title, before the evidence bridge, and the only film on the page", () => {
    for (const state of ["poster", "player"] as const) {
      media.state = state;
      const out = render();
      const title = out.indexOf('id="v34-title"');
      const film = out.indexOf("data-film-state");
      const bridge = out.indexOf('aria-label="Proof trace"');
      expect(title, state).toBeGreaterThan(-1);
      expect(film, state).toBeGreaterThan(title);
      expect(film, state).toBeLessThan(bridge);
      expect(out.match(/data-film-state/g), state).toHaveLength(1);
      expect(out, state).toContain(`data-film-state="${state}"`);
    }
  });

  it("no longer mounts the World instrument, and still offers the guide and the World as links", () => {
    for (const state of ["poster", "player"] as const) {
      media.state = state;
      const out = render();
      expect(out, state).not.toContain("data-world-instrument");
      expect(out, state).toContain('href="/guide"');
      expect(out, state).toContain('href="/world"');
      expect(out, state).toContain('href="#check-the-number"');
      expect(out, state).toContain('id="walkthrough"');
    }
  });

  it("hands the film's files to the slot only when they exist", () => {
    media.state = "player";
    let out = render();
    expect(out).not.toContain("poster=");
    expect(out).not.toContain("<track");
    media.poster = true;
    media.captions = true;
    out = render();
    expect(out).toContain('poster="/media/tavonel-c1-promo-v12-poster.jpg"');
    /* The promo carries its English subtitles burned in, so the home slot attaches no caption track. */
    expect(out).not.toContain("<track");
  });
});

describe("pipeline data", () => {
  it("has exactly four steps in the agreed order with the agreed one-word labels", () => {
    expect(PIPELINE_STEPS.map((s) => s.id)).toEqual([...PIPELINE_STEP_IDS]);
    expect(PIPELINE_STEPS.map((s) => s.id)).toEqual(["scan", "approve", "compile", "ask"]);
    expect(PIPELINE_STEPS.map((s) => s.ordinal)).toEqual(["01", "02", "03", "04"]);
    expect(PIPELINE_STEPS.map((s) => s.label)).toEqual(["Scan", "Approve", "Compile", "Ask"]);
  });

  it("writes a body of two or three sentences and a proof line for every step", () => {
    for (const step of PIPELINE_STEPS) {
      const sentences = step.body.split(/(?<=\.)\s+/);
      expect(sentences.length, step.id).toBeGreaterThanOrEqual(2);
      expect(sentences.length, step.id).toBeLessThanOrEqual(3);
      expect(step.proof.length, step.id).toBeGreaterThan(10);
      expect(step.heading.length, step.id).toBeGreaterThan(10);
    }
  });

  it("types no figure and makes no claim the site does not make elsewhere", () => {
    const text = JSON.stringify([PIPELINE_STEPS.map(({ ordinal: _ordinal, ...step }) => step), PIPELINE_SECTION, PIPELINE_CTA]);
    expect(text).not.toMatch(/\d/);
    expect(text).not.toMatch(/[ㄱ-ㆎ가-힣]/);
    expect(text).not.toMatch(/open[- ]source|instant|guarantee|always|100%/i);
  });

  it("resolves its call to actions: the proof, the plans, the comparison", () => {
    expect(PIPELINE_CTA.primary).toMatchObject({ key: "explore", href: "/explore", label: "Walk the three-minute proof →" });
    expect(PIPELINE_CTA.secondary).toMatchObject({ key: "pricing", href: "/pricing", label: "See plans →" });
    expect(PIPELINE_CTA.tertiary).toMatchObject({ key: "compare", href: "/compare", label: "Compare with a plain file upload →" });
    for (const path of PIPELINE_DESTINATIONS) {
      expect(v34RouteByPath(path), path).toBeDefined();
      expect(v34RouteByPath(path)!.release, `${path} is held`).toBe("live");
    }
  });
});

describe("pipeline render", () => {
  const out = renderToStaticMarkup(createElement(Pipeline, { steps: PIPELINE_STEPS, label: PIPELINE_SECTION.tablistLabel, cta: PIPELINE_CTA }));
  const decoded = out.replace(/&#x27;/g, "'");
  const anchor = (href: string) => [...out.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]).find((tag) => tag.includes(`href="${href}"`)) ?? "";

  it("renders a tablist of four tabs wired to four panels, all present in the server HTML", () => {
    expect(out.match(/role="tablist"/g)).toHaveLength(1);
    expect(out.match(/role="tab"/g)).toHaveLength(4);
    expect(out.match(/role="tabpanel"/g)).toHaveLength(4);
    expect(out).not.toMatch(/\shidden(?:=|\s|>)/);
    for (const step of PIPELINE_STEPS) {
      expect(decoded).toContain(step.heading);
      expect(decoded).toContain(step.body);
      expect(decoded).toContain(step.proof);
    }
    const tabs = [...out.matchAll(/<button\b[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
    expect(tabs[0]).toContain('aria-selected="true"');
    for (const tab of tabs.slice(1)) expect(tab).toContain('aria-selected="false"');
    for (const tab of tabs) {
      const controls = tab.match(/aria-controls="([^"]+)"/)![1]!;
      expect(out).toContain(`id="${controls}"`);
    }
    expect(tabs.map((t) => t.match(/tabindex="(-?\d)"/)![1])).toEqual(["0", "-1", "-1", "-1"]);
  });

  it("carries the three actions with their analytics hooks, two as buttons and the third as a text link", () => {
    expect(anchor("/explore")).toContain('data-analytics="pipeline-explore"');
    expect(anchor("/pricing")).toContain('data-analytics="pipeline-pricing"');
    expect(anchor("/compare")).toContain('data-analytics="pipeline-compare"');
    expect(out.match(/<a\b/g)).toHaveLength(3);
  });

  it("is wired like the walkthrough: arrow, Home and End keys, no timer and no autoplay", () => {
    const source = read("components/v34/routes/home/pipeline.tsx").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const key of ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"]) expect(source).toContain(`"${key}"`);
    expect(source).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|autoplay/i);
  });

  it("keeps its buttons at least 44px and its text at least 14px", () => {
    const css = read("components/v34/routes/home/pipeline.module.css");
    expect(css).toMatch(/\.tab \{[^}]*min-height: 5[0-9]px/);
    expect(css).toMatch(/\.textLink \{[^}]*min-height: 44px/);
    const sizes = [...css.matchAll(/font-size:\s*([\d.]+)rem/g)].map((m) => Number(m[1]) * 16);
    for (const [, name, size] of css.matchAll(/(\.[a-zA-Z]+)\s*\{[^}]*font-size:\s*([\d.]+)rem/g)) {
      if (["body", "heading"].includes(name!.slice(1))) expect(Number(size) * 16, name).toBeGreaterThanOrEqual(14);
    }
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(12);
  });
});

describe("pipeline on the home page", () => {
  it("follows the walkthrough and comes before the cases, one band each", () => {
    const out = renderToStaticMarkup(createElement(HomeBody));
    const walkthrough = out.indexOf('id="walkthrough"');
    const pipeline = out.indexOf("data-pipeline");
    const cases = out.indexOf("Built around the decision");
    expect(pipeline).toBeGreaterThan(walkthrough);
    expect(pipeline).toBeLessThan(cases);
    expect(out).toContain(PIPELINE_SECTION.title);
  });
});
