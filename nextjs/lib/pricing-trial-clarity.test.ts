import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TRIAL_ALLOWANCE } from "./site-navigation";

const source = readFileSync(new URL("../components/pricing-page-client.tsx", import.meta.url), "utf8");

describe("pricing trial and privacy copy", () => {
  it("states the trial facts as one line, derived from the enforced allowance", () => {
    expect(TRIAL_ALLOWANCE).toEqual({ days: 7, files: 3, pages: 50 });
    expect(source).toContain(
      "`${TRIAL_ALLOWANCE.days} days free · No card required · Up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages`",
    );
  });

  it("states the training and ZDR facts in the FAQ, without the superseded provider-training caveat", () => {
    expect(source).toContain("Your documents are not used to train shared models. Direct scan OCR uses provider ZDR where enabled.");
    expect(source).not.toContain("unless the account opts out");
  });

  it("does not offer API keys or MCP to the free evaluation", () => {
    expect(source).toContain("the free evaluation includes neither API keys nor MCP.");
    expect(source).toContain("every paid plan includes compiling");
  });
});
