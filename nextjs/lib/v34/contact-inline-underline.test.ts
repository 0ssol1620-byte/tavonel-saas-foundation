import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/*
  /contact's in-sentence links (`.inline`: Security, Subprocessors, Trust Center, ...) had no underline in
  the browser: computed `text-decoration: none`, weight 600 against 400, and a link colour only 1.91:1
  against the paragraph text. Colour was the sole cue (WCAG 1.4.1, use of colour). The underline is now
  declared on the rule, so it no longer depends on what the cascade supplies.
*/
const css = readFileSync(join(process.cwd(), "components/v34/routes/contact/contact.module.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const topLevelRule = (selector: string) =>
  [...css.matchAll(new RegExp(`(?:^|\\n)${selector.replace(/\./g, "\\.")}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]).join(" ");

describe("/contact in-sentence links", () => {
  it("underlines .inline, so the link is not told apart by colour alone", () => {
    const rule = topLevelRule(".inline");
    expect(rule).toMatch(/text-decoration:\s*underline/);
    expect(rule).toMatch(/text-underline-offset:\s*3px/);
  });

  it("does not take the underline away on hover or focus", () => {
    expect(css).not.toMatch(/\.inline[^{]*\{[^}]*text-decoration:\s*none/);
  });
});
