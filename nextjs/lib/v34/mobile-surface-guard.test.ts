import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/*
  S55 mobile audit (390px). Three defects the live site showed, each pinned at the sheet that caused it.

  1. A <caption> inside a table that the phone stack turns into `display: block` is wrapped in an
     anonymous, content-sized table box. With `overflow-wrap: anywhere` its minimum width is one
     character, so "FP-200 maintenance interval" set one character per line in a 14px column.
     Every sheet that stacks a table on a phone must give its caption a block box of its own.
  2. The /journal reference hub printed its entries as a bare list with the deep ground's blue,
     underlined link colour. The entries are dark glass cards with a lime link.
  3. /world printed the public sample's file tree as a full-width paper card (hex ink, --tv-action
     links) in the middle of a deep page. It is a glass panel in the deep ink pair.
*/

const root = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
/** The body of the first rule whose selector list contains `selector`, inside the last `@media` block of the sheet. */
function phoneRule(css: string, selector: string): string | undefined {
  const media = strip(css).split(/@media \([^)]*\)\s*\{/).slice(1);
  for (const block of media.reverse()) {
    for (const [, sel, body] of block.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (sel!.split(",").some((s) => s.trim() === selector)) return body;
    }
  }
  return undefined;
}

describe("a stacked table's caption keeps a block box on a phone", () => {
  it.each([
    ["components/v34/bands/compile-band.module.css", ".table", ".title"],
    ["components/v34/ui/scroll-table.module.css", ".table", ".caption"],
  ])("%s", (path, table, caption) => {
    const css = read(path);
    expect(phoneRule(css, table), `${path}: ${table} stacks as a block`).toMatch(/display:\s*block/);
    expect(phoneRule(css, caption), `${path}: ${caption} is a block of its own`).toMatch(/display:\s*block/);
  });
});

describe("/journal reference hub", () => {
  const css = strip(read("components/v34/routes/journal/journal.module.css"));
  const rule = (name: string) => css.match(new RegExp(`\\.${name}\\s*\\{([^}]*)\\}`))?.[1] ?? "";

  it("draws each entry as a glass card, not a bare row", () => {
    const item = rule("referenceItem");
    expect(item).toMatch(/background:\s*var\(--v34-glass\)/);
    expect(item).toMatch(/border:\s*1px solid var\(--v34-glass-edge\)/);
    expect(item).toMatch(/(?:^|[;\s])color\s*:/);
  });

  it("sets the entry link in the lime with no underline, and stretches it over the card", () => {
    const link = rule("referenceLink");
    expect(link).toMatch(/color:\s*var\(--v34-lime\)/);
    expect(link).toMatch(/text-decoration:\s*none/);
    expect(link).not.toMatch(/--v34-fg-link/);
    expect(css).toMatch(/\.referenceLink::after\s*\{[^}]*inset:\s*0/);
  });

  it("keeps the focus ring on the focused link itself, not only on the card around it", () => {
    // The keyboard harness reads the focused element's own outline or box-shadow; a ring drawn on the
    // card through :has() leaves the stretched link with none, and the stretched ::after hides the link's own.
    const ring = css.match(/\.referenceLink:focus-visible\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(ring).toMatch(/outline:\s*3px solid var\(--v34-fg-focus\)/);
    expect(ring).not.toMatch(/outline:\s*none/);
  });
});

describe("/world public sample file tree", () => {
  const css = strip(read("components/public-package-proof.module.css"));

  it("is a deep-ground glass panel with no paper ink, no white preview and no --tv-action link", () => {
    expect(css).toMatch(/\.proof\s*\{[^}]*background:\s*var\(--v34-glass\)/);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/var\(--tv-canvas\)/);
    expect(css).not.toMatch(/(?:^|[;{\s])color:\s*var\(--tv-action\)/);
  });
});
