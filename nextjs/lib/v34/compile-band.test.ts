import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompileBand } from "@/components/v34/bands/compile-band";
import { SolutionsBody } from "@/components/v34/routes/solutions/solutions";
import { AutopilotBody } from "@/components/v34/routes/autopilot/autopilot";
import { CapabilitiesBody } from "@/components/v34/routes/capabilities/capabilities";
import { ChangesBody } from "@/components/v34/routes/changes/changes";
import { CompilerBody } from "@/components/v34/routes/compiler/compiler";
import { DevelopersBody } from "@/components/v34/routes/developers/developers";
import { EnterpriseBody } from "@/components/v34/routes/enterprise/enterprise";
import { EvidenceBody } from "@/components/v34/routes/evidence/evidence";
import { MethodsBody } from "@/components/v34/routes/methods/methods";
import { PlatformBody } from "@/components/v34/routes/platform/platform";
import { SecurityBody } from "@/components/v34/routes/security/security";
import { activationPolicy } from "@/lib/activation-policy";
import { sampleEvidencePage } from "@/lib/evidence-regions";

/*
  The compile band on the route heroes: product framing only. What these pin: the card carries no sample run
  (no document, digest, reviewer or date), the route's own stage is marked, and the routes that used to show the
  synthetic FP-200 block in or beside their hero render this card instead.
*/

const root = join(import.meta.dirname, "..", "..");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const textOf = (html: string) => html.replace(/<[^>]*>/g, " ");
const cardOf = (html: string) => html.match(/<div[^>]*data-compile-band=""[\s\S]*?<\/figure><\/div>/)![0];

/** What the retired block printed. */
const RETIRED = [/FP-200/, /SYNTHETIC/i, /sample-reviewer/, /2026-09-20/, /sha256/i, /manifest/i, /\b[0-9a-f]{8,}\b/];

describe("the card is product framing, not a sample run", () => {
  const html = renderToStaticMarkup(createElement(CompileBand));

  it("lists the stages in order and carries no retired value", () => {
    expect([...html.matchAll(/data-compile-stage="([a-z]+)"/g)].map((m) => m[1])).toEqual(["source", "compile", "review", "answer", "export"]);
    for (const pattern of RETIRED) expect(textOf(html), String(pattern)).not.toMatch(pattern);
    expect(textOf(html)).not.toMatch(/verified|\d/i);
  });

  it("marks exactly the stage the route asks for", () => {
    const marked = (markup: string) => [...markup.matchAll(/data-compile-stage="([a-z]+)" data-focus="true"/g)].map((m) => m[1]);
    expect(marked(html)).toEqual(["answer"]);
    expect(marked(renderToStaticMarkup(createElement(CompileBand, { focus: "review" })))).toEqual(["review"]);
  });

  it("is a server component with no drawn art", () => {
    const source = stripComments(readFileSync(join(root, "components/v34/bands/compile-band.tsx"), "utf8"));
    expect(source).not.toMatch(/["']use client["']|useState|useEffect|useRef|<svg\b|<img\b|<video\b|<canvas\b|next\/image|signed-product-demo/);
  });
});

describe("the routes that render it", () => {
  const ROUTES = {
    autopilot: () => createElement(AutopilotBody),
    capabilities: () => createElement(CapabilitiesBody, { status: { activationPolicy: { ...activationPolicy } }, failed: false }),
    changes: () => createElement(ChangesBody),
    compiler: () => createElement(CompilerBody),
    developers: () => createElement(DevelopersBody),
    enterprise: () => createElement(EnterpriseBody),
    evidence: () => createElement(EvidenceBody, { view: sampleEvidencePage() }),
    methods: () => createElement(MethodsBody),
    platform: () => createElement(PlatformBody),
    security: () => createElement(SecurityBody),
    solutions: () => createElement(SolutionsBody),
  } as const;

  for (const [name, body] of Object.entries(ROUTES)) {
    it(`/${name}: renders the card once, and no FP-200 sample frame`, () => {
      const rendered = renderToStaticMarkup(body());
      expect(rendered.match(/data-compile-band/g)).toHaveLength(1);
      for (const pattern of RETIRED) expect(textOf(cardOf(rendered)), String(pattern)).not.toMatch(pattern);
      // page-wide: /changes still names FP-200 lower down, in the Compiler Contract's entity example
      expect(textOf(rendered)).not.toMatch(/sample-reviewer|2026-09-20/);
      expect(rendered).not.toContain("PUBLIC SAMPLE · SYNTHETIC DATA");
    });
  }

  it("replaces the decorative art on the three routes that had it, and leaves no unused art file", () => {
    for (const name of ["compiler", "platform", "methods"]) expect(existsSync(join(root, "components/v34/routes", name, `${name}-art.tsx`)), name).toBe(false);
  });

  it("is imported by no other route body", () => {
    const routes = join(root, "components/v34/routes");
    const importers = readdirSync(routes).filter((name) =>
      readdirSync(join(routes, name)).some((f) => /\.tsx$/.test(f) && /<CompileBand\b/.test(readFileSync(join(routes, name, f), "utf8"))));
    expect(importers.sort()).toEqual(Object.keys(ROUTES).sort());
  });
});
