import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
  The More panel is inside <nav>, so `.nav button` (the icon-over-label stack of the icon rail and
  the bottom bar) reaches its rows. workspace-no1.css restyles the rows inside `@layer overrides`,
  and an unlayered rule beats a layered one whatever its specificity -- so the rows came out
  centred with the icon stacked above the label on a phone. The restoring rule has to be
  unlayered, one class heavier than `.nav button`, and cover every width where `.nav button`
  stacks (below 1280px).

  A browser check lives in e2e/workspace-more-panel-rows.spec.ts; this fails in the unit run.
*/

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const shell = read("../app/workspace/workspace-ultimate.module.css");
const panel = read("../app/workspace-no1.css");

const SELECTOR = ".nav :global(.one-path-more-panel) button";

/** The body of the `@media (max-width: 1279px)` block that holds the panel rows. */
function rowBlock() {
  const start = shell.indexOf(`${SELECTOR} {`);
  expect(start, "panel row rule in the shell module").toBeGreaterThanOrEqual(0);
  const open = shell.lastIndexOf("@media", start);
  expect(shell.slice(open, start)).toMatch(/^@media \(max-width: 1279px\)/);
  return shell.slice(start, shell.indexOf("}", start));
}

describe("More panel rows inside the rail", () => {
  it("are restored to one left-aligned line, grid icon / label / badge", () => {
    const rule = rowBlock();
    expect(rule).toMatch(/display:\s*grid/);
    expect(rule).toMatch(/grid-template-columns:\s*20px minmax\(0, 1fr\) auto/);
    expect(rule).toMatch(/justify-items:\s*stretch/);
    expect(rule).toMatch(/text-align:\s*left/);
    expect(rule).toMatch(/min-height:\s*44px/);
  });

  it("keep the review badge in the row rather than floating over the rail", () => {
    const start = shell.indexOf(`${SELECTOR} b {`);
    expect(start).toBeGreaterThanOrEqual(0);
    const rule = shell.slice(start, shell.indexOf("}", start));
    expect(rule).toMatch(/position:\s*static/);
    expect(rule).toMatch(/margin:\s*0/);
  });

  it("do not leave the rail bottom bar / icon rail rules, which stay as they were", () => {
    expect(shell).toMatch(/\.nav button \{ min-height: 52px; display: flex; flex-direction: column;/);
    expect(shell).toMatch(/\.nav button \{ grid-template-columns: 1fr; justify-items: center;/);
  });

  it("the panel rules the shell overrides are still layered (the reason this rule must be unlayered)", () => {
    const layerStart = panel.indexOf("@layer overrides {");
    const rowAt = panel.indexOf(".one-path-more-panel button {");
    expect(layerStart).toBeGreaterThanOrEqual(0);
    expect(rowAt).toBeGreaterThan(layerStart);
    // The shell rule sits at the top level of the module, outside any @layer.
    expect(shell).not.toMatch(/@layer/);
  });
});
