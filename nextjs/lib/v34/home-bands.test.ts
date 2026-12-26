import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  The film in the home hero (dark-theme stage 1) and the "How it works" band.
  Server renders. The film's two states are driven by mocking the file check, so
  no real media file has to exist.
*/

const media = vi.hoisted(() => ({ state: "poster" as "poster" | "player", poster: false }));

vi.mock("@/lib/v34/film-quiet-proof", async (original) => {
  const actual = await original<typeof import("@/lib/v34/film-quiet-proof")>();
  return {
    ...actual,
    quietProofState: () => media.state,
    quietProofHas: () => media.poster,
  };
});

import { FilmSlot } from "@/components/v34/routes/home/film-slot";
import { HomeBody } from "@/components/v34/routes/home/home";
import { QUIET_PROOF } from "@/lib/v34/film-quiet-proof";
import { WALKTHROUGH } from "@/components/v34/routes/home/home-content";
import { WALKTHROUGH_STEPS } from "@/lib/v34/walkthrough";
import { v34RouteByPath } from "./routes";

beforeEach(() => { media.state = "poster"; media.poster = false; });

const FILES = {
  src: "/media/tavonel-hero-loop-v13-9-2-28s-en.mp4",
  poster: "/media/tavonel-hero-loop-v13-9-2-poster.jpg",
  film: "/film/tavonel-brand-film-v13-9-2-en.mp4",
  durationLabel: "28 seconds",
  filmDurationLabel: "89 seconds",
};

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
  const html = (extra: Partial<{ src: string; poster: string; film: string }> = {}) =>
    renderToStaticMarkup(createElement(FilmSlot, { src: FILES.src, durationLabel: FILES.durationLabel, filmDurationLabel: FILES.filmDurationLabel, ...extra }));

  it("is the 28-second loop: muted, inline, on repeat, with no autoplay attribute and no native controls", () => {
    const out = html();
    expect(out).toContain('data-film-state="player"');
    const tag = out.match(/<video\b[^>]*>/)![0];
    // The native `controls` chrome is not used on the page: its four shadow controls are four tab stops on one
    // host, which the V34 keyboard walk reads as a trap. The loop is not scrubbed; the full film has its own dialog.
    expect(tag).not.toMatch(/\bcontrols\b/);
    // No autoplay attribute: the player starts the loop itself, only when the visitor allows motion.
    expect(tag).not.toMatch(/\bautoplay\b/);
    expect(tag).toContain('muted=""');
    expect(tag).toContain('loop=""');
    expect(tag).toContain('playsInline=""');
    expect(tag).toContain('preload="none"');
    expect(tag).toContain(`width="${QUIET_PROOF.width}"`);
    expect(tag).toContain(`height="${QUIET_PROOF.height}"`);
    expect(tag).toMatch(/aria-labelledby="[^"]+"/);
    expect(tag).toContain("data-hero-loop");
    expect(out).toContain(`<source src="${FILES.src}" type="video/mp4"/>`);
    // Both cuts carry their English subtitles burned in: no separate caption track.
    expect(out).not.toContain("<track");
    expect(out).not.toContain("srcLang");
    const label = tag.match(/aria-labelledby="([^"]+)"/)![1]!;
    expect(out).toContain(`id="${label}"`);
  });

  it("opens the 89-second film from one named control in a native dialog, with sound and native controls", () => {
    const out = html({ film: FILES.film });
    const open = out.match(/<button\b[^>]*aria-haspopup="dialog"[^>]*>/)![0];
    const openButton = out.match(/<button\b[^>]*aria-haspopup="dialog"[\s\S]*?<\/button>/)![0];
    expect(open).toContain('type="button"');
    expect(openButton).toContain("Watch the full film");
    expect(openButton).toContain("89 seconds");
    const dialogId = open.match(/aria-controls="([^"]+)"/)![1]!;
    expect(out).toContain(`<dialog id="${dialogId}"`);
    expect(out).toMatch(/<dialog[^>]*aria-labelledby="[^"]+"/);
    const filmTag = out.match(/<video\b[^>]*data-full-film[^>]*>/)![0];
    expect(filmTag).toContain('controls=""');
    expect(filmTag).not.toMatch(/autoplay|loop|muted/i);
    expect(out).toContain(`<source src="${FILES.film}" type="video/mp4"/>`);
    // One control on the hero, one Close inside the dialog: no other button.
    expect(out.match(/<button\b/g)).toHaveLength(2);
    expect(out).toContain(">Close</button>");
  });

  it("draws no watch control and no dialog when the full film is not given", () => {
    const out = html();
    expect(out).not.toContain("<dialog");
    expect(out).not.toMatch(/aria-haspopup="dialog"/);
    expect(out.match(/<button\b/g) ?? []).toHaveLength(0);
  });

  it("names the loop in its caption, with its length", () => {
    expect(html()).toMatch(/<figcaption[^>]*>Tavonel C1, a product film, (?:<!-- -->)?28 seconds/);
  });

  it("adds the poster only when given one, as the page's one high-priority preload and never without a film", () => {
    expect(html()).not.toContain("poster=");
    expect(html()).not.toMatch(/rel="preload"/);
    const out = html({ poster: FILES.poster });
    expect(out).toContain(`poster="${FILES.poster}"`);
    expect(out).toMatch(/<link[^>]*rel="preload"[^>]*as="image"[^>]*>/);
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
      expect(out, state).toContain('href="#proof-trace"');
      expect(out, state).toContain('id="proof-trace"');
      expect(out, state).toContain('id="walkthrough"');
    }
  });

  it("hands the film's files to the slot only when they exist, and always the full film's URL", () => {
    media.state = "player";
    let out = render();
    expect(out).not.toContain("poster=");
    expect(out).not.toContain("<track");
    expect(out).toContain(`<source src="${FILES.src}" type="video/mp4"/>`);
    expect(out).toContain(`<source src="${FILES.film}" type="video/mp4"/>`);
    media.poster = true;
    out = render();
    expect(out).toContain('poster="/media/tavonel-hero-loop-v13-9-2-poster.jpg"');
    /* Both cuts carry their English subtitles burned in, so the home slot attaches no caption track. */
    expect(out).not.toContain("<track");
    /* The full film is a static file outside the traced media folder, so its link is not gated on a file check. */
    expect(out).not.toContain("tavonel-c1-promo-v12");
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
