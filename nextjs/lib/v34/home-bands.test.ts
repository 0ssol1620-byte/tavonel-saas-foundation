import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  The film in the home hero (dark-theme stage 1) and the "How it works" band.
  Server renders. The film's two states are driven by mocking the file check, so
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
import { HomeBody } from "@/components/v34/routes/home/home";
import { QUIET_PROOF } from "@/lib/v34/film-quiet-proof";
import { WALKTHROUGH } from "@/components/v34/routes/home/home-content";
import { WALKTHROUGH_STEPS } from "@/lib/v34/walkthrough";
import { v34RouteByPath } from "./routes";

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

describe("the How it works band", () => {
  const out = () => renderToStaticMarkup(createElement(HomeBody)).replace(/&#x27;/g, "'");
  const band = () => {
    const html = out();
    return html.slice(html.indexOf('id="walkthrough"'), html.indexOf("Built around the decision"));
  };

  it("is one band: its title, the one-line World definition, then one tablist of four steps", () => {
    const html = band();
    expect(html).toContain(WALKTHROUGH.title);
    expect(html.indexOf(WALKTHROUGH.lead)).toBeGreaterThan(-1);
    expect(html.indexOf(WALKTHROUGH.lead)).toBeLessThan(html.indexOf('role="tablist"'));
    expect(html.match(/role="tablist"/g)).toHaveLength(1);
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    expect(html.match(/role="tabpanel"/g)).toHaveLength(4);
    for (const step of WALKTHROUGH_STEPS) {
      expect(html).toContain(step.heading);
      expect(html).toContain(step.body);
      expect(step.check, step.label).toBeTruthy();
      expect(html).toContain(step.check!);
    }
    expect(out()).not.toContain("data-pipeline");
  });

  it("places the rounding example inside Keep current, and only there", () => {
    const panels = band().split('role="tabpanel"').slice(1);
    const figures = WALKTHROUGH_STEPS[2]!.record.figures!;
    for (const { source, value } of figures) {
      expect(panels[2]).toContain(source);
      expect(panels[2]).toContain(value);
    }
    expect(WALKTHROUGH_STEPS.filter((step) => step.record.figures).map((step) => step.label)).toEqual(["Keep current"]);
  });

  it("carries the three actions with their analytics hooks, to live routes", () => {
    const { primary, secondary, tertiary } = WALKTHROUGH.actions;
    expect(primary).toMatchObject({ href: "/explore", label: "Walk the three-minute proof →" });
    expect(secondary.href).toBe("/pricing");
    expect(tertiary.href).toBe("/compare");
    const html = band();
    for (const { analytics, href } of [primary, secondary, tertiary]) {
      const tag = [...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]).find((a) => a.includes(`data-analytics="${analytics}"`));
      expect(tag, analytics).toContain(`href="${href}"`);
    }
    for (const { href } of [secondary, tertiary]) expect(v34RouteByPath(href)!.release, `${href} is held`).toBe("live");
  });

  it("comes before the cases", () => {
    const html = out();
    expect(html.indexOf('id="walkthrough"')).toBeLessThan(html.indexOf("Built around the decision"));
  });
});
