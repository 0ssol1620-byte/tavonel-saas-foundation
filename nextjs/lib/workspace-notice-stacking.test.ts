import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
  The toast `.notice` is fixed and carries z-index: 70. `.notice.static` turns it into an in-flow
  paragraph (position: static), but z-index is not part of "position": a flex or grid item takes
  z-index whatever its position. In the workspace the notice (the Ask World picker is one) is such
  an item, so it kept z-index 70 and painted above the rail's "Tools and settings" panel
  (z-index 12) -- on a phone the menu and the picker printed through each other.

  A browser check for this lives in e2e/workspace-more-panel-overlap.spec.ts; this is the part that
  fails in the unit run, before anyone opens a page.
*/

const css = readFileSync(new URL("../app/tavonel-workspace.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const rule = (selector: string) => {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} rule`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
};

describe("workspace notice stacking", () => {
  it("the toast keeps its z-index, so it still floats above the page", () => {
    expect(rule(".notice")).toMatch(/position:\s*fixed/);
    expect(rule(".notice")).toMatch(/z-index:\s*70/);
  });

  it("the in-flow notice drops the toast's z-index together with its position", () => {
    const staticNotice = rule(".notice.static");
    expect(staticNotice).toMatch(/position:\s*static/);
    expect(staticNotice).toMatch(/z-index:\s*auto/);
  });
});
