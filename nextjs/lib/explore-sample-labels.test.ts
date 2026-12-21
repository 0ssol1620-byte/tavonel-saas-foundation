import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import secCorpusManifest from "../public/explore-sample/sec-corpus-manifest.json";

/*
  WG-034 / WG-038 / WG-091: the three things /explore has to say about itself.

  The route publishes a capture date, the scope it covers and the words "read-only sample". The
  date has to keep coming from the acquisition manifest rather than from a string somebody typed,
  because a typed date survives a re-acquisition of the sources and silently becomes wrong.

  The last test is the one the blueprint asks for in its §6.1 and the only one that cannot be
  checked by reading rendered output: that nothing on this route pretends to be compiling. A
  simulated progress sequence needs a timer to advance it, and there is no timer on the route --
  which is also the reason exploring the sample costs no processing (WG-091).
*/
const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");

describe("the Explore sample says what it is", () => {
  it("reads the capture date off the acquisition manifest", () => {
    const page = read("../app/explore/page.tsx");
    expect(page).toContain("secCorpusManifest.generatedAt.slice(0, 10)");
    // And the manifest still carries one, in the shape the label prints.
    expect(secCorpusManifest.generatedAt.slice(0, 10)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("prints the capture date, the scope and the words read-only sample", () => {
    const stage = read("../components/explore/evidence-workbench.tsx");
    expect(stage).toContain("Read-only sample · sources captured {capturedOn}");
    expect(stage).toContain("{technical.documents.length} public");
  });

  it("says the entry tagline once and keeps the sample header to scope", () => {
    const stage = read("../components/explore/evidence-workbench.tsx");
    const frame = read("../components/explore/explore-stage.tsx");
    // The workbench no longer repeats the line the stage head already prints under its H1.
    expect(stage).not.toContain("Follow it to the source");
    expect(frame).toContain("A result is only the beginning. Follow it to the source.");
    // The read-only disclosure stays in the header; the filing count and manifest follow the questions.
    const header = stage.slice(stage.indexOf("styles.intro"), stage.indexOf("styles.tabs"));
    expect(header).toContain("Read-only sample · sources captured {capturedOn}");
    expect(header).not.toContain("reproducibility");
    expect(stage.indexOf('href="/reproducibility"')).toBeGreaterThan(stage.indexOf("styles.questions"));
    // Phones: the stage head does not repeat the site header's links above the first question.
    const css = read("../components/explore/explore-stage.module.css").replace(/\r\n/g, "\n");
    const phone = css.slice(css.lastIndexOf("@media (max-width: 760px)"));
    expect(phone).toMatch(/@media \(max-width: 760px\) \{[^@]*\.headHint \{ display: none; \}[^@]*\.siteLinks \{ display: none; \}/);
  });

  it("never simulates a compile on this route", () => {
    /*
      WG-034 and WG-091: the World is compiled once at build time and the route reads it. A
      progress sequence would need a timer to advance, and there is none in the page or in any
      component of the stage -- which is also why exploring the sample costs no processing.

      2026-09-19, D7. There is now exactly ONE timer under `components/explore`, and it is not a
      sequence: `world_explore_60s` counts a minute of VISIBLE dwell and its only effect is a
      `trackFunnelOnce` call -- it renders nothing, sets no state and advances no view. The ban
      is narrowed to say that rather than dropped, because "no timer" was never the invariant;
      "nothing here advances on a clock" is, and a count with a carve-out still fails the day a
      second timer appears. The packet viewer also has a user-triggered timeout that clears only
      the clipboard confirmation; it does not advance a compilation or a view.
    */
    const directory = resolve(import.meta.dirname, "../components/explore");
    const sources = [
      ["page.tsx", read("../app/explore/page.tsx")],
      ...readdirSync(directory)
        .filter((name) => name.endsWith(".tsx"))
        .map((name) => [name, readFileSync(resolve(directory, name), "utf8")]),
    ];
    for (const [name, source] of sources) {
      const timers = [...source.matchAll(/set(?:Interval|Timeout)\(/g)].length;
      const dwell = source.includes('trackFunnelOnce("world_explore_60s")') ? 1 : 0;
      const copyReset = name === "mcp-packet-viewer.tsx" && /window\.setTimeout\(\(\) => \{\s*setCopiedPane\(\(current\) => \(current === pane \? null : current\)\);\s*\}, 2000\)/.test(source) ? 1 : 0;
      expect(timers, `unexpected timer in ${name}`).toBe(dwell + copyReset);
      expect(source).not.toMatch(/Compiling|Processing\.\.\./);
    }
    expect(read("../app/explore/page.tsx")).not.toContain('"use client"');
  });
});
