import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EvidenceBand } from "@/components/v34/bands/evidence-band";
import { PersonaEvidenceBand, personaBandView } from "@/components/v34/bands/evidence-band";
import { MarketsBody } from "@/components/v34/routes/markets/markets";
import { PersonalBody } from "@/components/v34/routes/personal/personal";
import { RealestateBody } from "@/components/v34/routes/realestate/realestate";
import { ResearchBody } from "@/components/v34/routes/research/research";
import { TradingBody } from "@/components/v34/routes/trading/trading";
import { CreatorsBody } from "@/components/v34/routes/creators/creators";
import { PERSONA_ROUTES, PERSONA_SAMPLES, personaSample, type PersonaSample } from "./persona-samples";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { exploreSampleWorld } from "@/lib/explore-sample";
import { sourcePageRaster, sourceRegionRaster } from "@/lib/source-page-rasters";
import { isSha256Hex, scanRender, renderViolations } from "./route-provenance";
import { LICENSE_ALLOWLIST, licenseProblems, SOURCE_LICENSES } from "./source-licenses";
import { scan, withoutProofSurfaces } from "../../scripts/check-proof-surface.mjs";

/*
  PR-5: the evidence band, the first route migrated onto ProofSurface (first on /research).

  What these pin: the band is a source-evidence ProofSurface whose digest is the sha256 of the real source
  PDF; the committed page raster and every committed region crop on that page hash to the manifest on disk
  (P02); the excerpt and locator on screen are the selected region's own record (P04); the licence row of the
  band's source is on the allowlist (P10); the coordinate space is named (P06, partial: rotation and CropBox
  are not in the manifest); and /research no longer carries the concept art the band replaced.
  S03: /research and /engineering now open on their own domain proof cards (ClaimTrace, ControlRevisionDiff)
  instead of the band; the cards' own contents are pinned in domain-proofs.test.ts.
*/

const root = join(import.meta.dirname, "..", "..");
const publicFile = (publicPath: string) => readFileSync(join(root, "public", publicPath));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const bare = (digest: string) => digest.replace(/^sha256:/, "");
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

const view = sampleEvidencePage();
const first = view.regions[0]!;
const html = renderToStaticMarkup(createElement(EvidenceBand));
const digest = bare(view.source.digest);
const manifest = JSON.parse(readFileSync(join(root, "public/explore-sample/pages/pages.manifest.json"), "utf8")) as {
  pages: { sourceFile: string; sourceSha256: string; page: number; file: string; sha256: string; regions: { bbox1000: number[]; file: string; sha256: string }[] }[];
};
const entry = manifest.pages.find((p) => p.sourceSha256 === view.source.digest && p.page === view.source.page)!;

describe("the band is a source-evidence proof surface", () => {
  it("renders one ProofSurface of class source-evidence, from a public source", () => {
    expect(html.match(/data-proof-surface/g)).toHaveLength(1);
    expect(html).toContain('data-asset-class="source-evidence"');
    expect(html).toContain('data-origin="public-source"');
    expect(html).toContain('data-verified="false"');
  });

  it("carries the sha256 of the real source PDF, which is the manifest's source digest", () => {
    expect(isSha256Hex(digest)).toBe(true);
    expect(html).toContain(`data-provenance-digest="${digest}"`);
    expect(entry, "the band's page has a manifest entry").toBeDefined();
    expect(bare(entry.sourceSha256)).toBe(digest);
    expect(sha256(publicFile(`explore-sample/${view.source.filename}`))).toBe(digest);
  });

  it("names the sample World by its own id and prints the provenance line for it", () => {
    const line = `public source · ${exploreSampleWorld.world.id} · hash ${digest.slice(0, 8)}`;
    expect(html).toContain(`data-provenance-line="">${line}<`);
  });

  it("governs every visual it draws, and draws no image of its own", () => {
    const scanned = scanRender(html);
    expect(scanned.visuals.map((v) => v.tag)).toEqual(["img"]);
    expect(scanned.visuals.every((v) => v.governed && v.digest === digest)).toBe(true);
    expect(renderViolations(scanned)).toEqual([]);
    const whole = stripComments(readFileSync(join(root, "components/v34/bands/evidence-band.tsx"), "utf8"));
    const [source, personaSource] = whole.split("export function PersonaEvidenceBand");
    expect(source).not.toMatch(/<svg\b|<img\b|<video\b|<canvas\b|next\/image/);
    // PR-6: the persona band below it draws crops, and only inside its ProofSurface; it never draws an svg, video or canvas.
    expect(personaSource).toMatch(/<img\b/);
    expect(withoutProofSurfaces(personaSource!)).not.toMatch(/<svg\b|<img\b|<video\b|<canvas\b|next\/image/);
    // The route checker reads components/v34/routes/** only; the band lives in bands/ and the migrated route has nothing left to count.
    expect(Object.keys(scan()).filter((file) => file.startsWith("components/v34/bands/"))).toEqual([]);
  });

  it("names the coordinate space of the box it locates (P06, partial)", () => {
    expect(html).toContain(`${view.source.filename} · page ${view.source.page} · region ${first.bbox1000.join(", ")}`);
    expect(stripComments(readFileSync(join(root, "components/v34/bands/evidence-band.tsx"), "utf8"))).toContain('coordinateSpace: "bbox1000"');
  });
});

describe("P02: the committed rasters are the bytes the manifest says", () => {
  it("hashes the page file on disk to the manifest's sha256", () => {
    const raster = sourcePageRaster(view.source.digest, view.source.page)!;
    expect(raster.file).toBe(view.image!.src);
    expect(sha256(publicFile(view.image!.src))).toBe(bare(raster.sha256));
    expect(html).toContain(`src="${view.image!.src}"`);
  });

  it("hashes every committed region crop of that page to the manifest's sha256", () => {
    expect(entry.regions.length).toBeGreaterThan(0);
    for (const crop of entry.regions) expect(sha256(publicFile(crop.file)), crop.file).toBe(bare(crop.sha256));
  });

  it("hashes the selected region's own crop when one is committed, and the band draws none", () => {
    const crop = sourceRegionRaster(view.source.digest, view.source.page, first.bbox1000);
    // The first region of this page has no committed crop (the crops are the four a proof pick uses), so
    // there is nothing to hash and nothing to serve; if one is ever committed it must match.
    if (crop) expect(sha256(publicFile(crop.file))).toBe(bare(crop.sha256));
    expect(html).not.toMatch(/-r\d+-\d+-\d+-\d+\.webp/);
  });
});

describe("P04: what is shown is the selected record", () => {
  it("selects the first region, and shows its excerpt and its locator", () => {
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(view.regions.length - 1);
    // the selected row, the quotation and the locator all carry the first region's own text
    expect(html).toContain(`${escape(first.excerpt)}${first.excerptTruncated ? "…" : ""}</blockquote>`);
    expect(html).toContain(`>${escape(first.locator)}</p>`);
  });

  it("draws the selected region's box at its own coordinates", () => {
    const [x0, y0, x1, y1] = first.bbox1000;
    expect(html).toContain(`left:${x0 / 10}%;top:${y0 / 10}%;width:${(x1 - x0) / 10}%;height:${(y1 - y0) / 10}%`);
  });

  it("keeps the region list expanded, with a row per region and no disclosure", () => {
    expect(html).not.toContain("<details");
    expect(html.match(/aria-pressed=/g)).toHaveLength(view.regions.length);
  });

  it("says what it is: a page of the public sample World's filing, and not the evidence of the page it sits on", () => {
    expect(html).toContain(view.source.filename);
    expect(html).toContain(`Page ${view.source.page} of ${view.source.pageCount}`);
    expect(html).toContain(`${view.regions.length} evidence regions`);
    expect(html).toContain("not evidence for the records on this page");
    expect(html).toMatch(/public SEC filing/);
    expect(html).not.toMatch(/TRAPPIST|NASA|Webb/i);
  });

  it("holds the decorative connector out of the accessibility tree", () => {
    expect(html).toMatch(/<span class="[^"]*" aria-hidden="true"><\/span>/);
    const css = readFileSync(join(root, "components/v34/bands/evidence-band.module.css"), "utf8");
    expect(css).toMatch(/\.connector\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(/max-width:\s*480px/);
  });
});

describe("P10: the band's source is licensed for a raster", () => {
  it("has a raster row on the allowlist, and the whole manifest has no problem", () => {
    const row = SOURCE_LICENSES.find((r) => r.id === view.source.filename);
    expect(row, `${view.source.filename} has no licence row`).toBeDefined();
    expect(row!.use).toBe("raster");
    expect(row!.kind).toBe("public-source");
    expect(LICENSE_ALLOWLIST).toContain(row!.license);
    expect(licenseProblems(SOURCE_LICENSES).filter((p) => p.startsWith(view.source.filename))).toEqual([]);
    expect(licenseProblems(SOURCE_LICENSES)).toEqual([]);
  });
});

describe("/research after the migration", () => {
  const body = renderToStaticMarkup(createElement(ResearchBody));

  it("opens on the claim trace and carries no concept art, photograph or illustration tag", () => {
    expect(body).toContain("data-claim-trace");
    expect(body).not.toContain("data-evidence-band");
    expect(body).toContain("data-proof-surface");
    expect(body).toContain("data-provenance-digest");
    expect(body).not.toContain(">Illustration<");
    expect(body).not.toContain("Concept image");
    expect(body).not.toContain("Original concept artwork");
    expect(body).not.toContain("<svg");
  });

  it("draws no visual at all: the claim trace is text, so nothing sits outside a proof surface", () => {
    expect(scanRender(body).visuals).toEqual([]);
  });
});

/*
  PR-6: the persona band, the three invented sample documents on the routes that carry them. /markets and
  /personal are live; /trading, /realestate and /creators are held and take the same band.
*/
const BODY = { "/markets": MarketsBody, "/trading": TradingBody, "/realestate": RealestateBody, "/personal": PersonalBody, "/creators": CreatorsBody } as const;
const routeHtml = (route: keyof typeof BODY) => renderToStaticMarkup(createElement(BODY[route]));
/** The band alone: from its wrapper to the end of its frame. */
const bandOf = (html: string) => {
  const from = html.indexOf("data-persona-band=");
  return html.slice(from, html.indexOf("</figure>", from));
};
const personaRoutes = Object.entries(PERSONA_ROUTES).flatMap(([persona, routes]) => routes.map((route) => ({ persona, route })));

describe("PR-6: every route of every persona carries its band", () => {
  it("covers exactly the five routes the persona table names, and no route twice", () => {
    expect(personaRoutes.map((r) => r.route).sort()).toEqual(Object.keys(BODY).sort());
  });

  for (const { persona, route } of personaRoutes) {
    const sample = personaSample(persona as PersonaSample["persona"]);
    const html = routeHtml(route as keyof typeof BODY);

    it(`${route} renders one ${persona} band: a synthetic-sample ProofSurface with the document's pinned digest`, () => {
      expect(html.match(/data-persona-band=/g)).toHaveLength(1);
      expect(html).toContain(`data-persona-band="${persona}"`);
      const band = bandOf(html);
      expect(band).toContain('data-asset-class="synthetic-sample"');
      expect(band).toContain('data-origin="public-source"');
      expect(band).toContain('data-verified="false"');
      expect(band).toContain(`data-provenance-digest="${bare(sample.document.sha256)}"`);
      expect(band).toContain(`public source · ${sample.document.documentId} · hash ${bare(sample.document.sha256).slice(0, 8)}`);
      expect(renderViolations(scanRender(html))).toEqual([]);
    });

    it(`${route} labels what it is inside the frame, and links nothing into /explore`, () => {
      const band = bandOf(html);
      expect(band).toContain("PUBLIC SAMPLE · SYNTHETIC DATA");
      expect(band).toContain(">Sample document<");
      expect(band).toContain(">Invented for this demo<");
      expect(band).toContain(escape(sample.document.title));
      // RegionHighlight's "Open this region in Explore" would open the Apple World's region, not this one's.
      expect(band).not.toMatch(/\/explore|Open this region in Explore/);
    });

    it(`${route} shows every highlight, with the source's own words and the box as measured`, () => {
      expect(sample.highlights.length).toBeGreaterThanOrEqual(3);
      for (const h of sample.highlights) {
        expect(html, h.key).toContain(`data-persona-entry="${h.key}"`);
        expect(html, h.key).toContain(`>${escape(h.question)}</h3>`);
        expect(html, h.key).toContain(`${escape(h.excerpt)}</blockquote>`);
        expect(html, h.key).toContain(`region ${h.bbox1000.join(", ")} · per mille of the page`);
        expect(html, h.key).toContain(`src="${h.crop.file}" width="${h.crop.width}" height="${h.crop.height}"`);
      }
    });

    it(`${route} draws every image inside the frame, lazy, sized, with a figure-free alt`, () => {
      const imgs = [...html.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
      expect(imgs).toHaveLength(sample.highlights.length);
      for (const img of imgs) {
        expect(img).toContain('loading="lazy"');
        expect(img).toContain('decoding="async"');
        expect(img).toMatch(/width="\d+" height="\d+"/);
        const alt = /alt="([^"]*)"/.exec(img)?.[1] ?? "";
        expect(alt.length).toBeGreaterThan(20);
        // the figures stay in the text beside the image, where a reader can see what they count
        expect(alt.replace(/\bpage \d+\b/, "")).not.toMatch(/\d/);
      }
      const scanned = scanRender(html);
      expect(scanned.visuals.filter((v) => v.tag === "img").every((v) => v.governed && v.digest === bare(sample.document.sha256))).toBe(true);
    });

    it(`${route}: every digit run the band prints is in the document's own region text`, () => {
      const band = bandOf(html);
      const visible = band.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
      const regionText = sample.input.regions.map((r) => r.text).join(" ") + " " + sample.document.title;
      // locators and page numbers are measured coordinates, not claims; blank them, then every other number must be in the region text
      const claims = visible.replace(/page \d+ · region [\d, ]+ · per mille of the page/g, " ").replace(/hash [0-9a-f]{8}/g, " ").replace(/\b(?:Read )?page \d+\b/g, " ");
      const numbers = claims.match(/\d[\d,.]*\d|\d/g) ?? [];
      expect(numbers.length).toBeGreaterThan(0);
      for (const n of numbers) expect(regionText, `${route} prints ${n}`).toContain(n);
    });

    it(`${route}'s band comes before the first section of the route's own copy`, () => {
      expect(html.indexOf("data-persona-band=")).toBeGreaterThan(html.indexOf("<h1"));
    });
  }

  it("the two live routes put the band right after the hero", () => {
    for (const route of ["/markets", "/personal"] as const) {
      const html = routeHtml(route);
      const afterHero = html.slice(html.indexOf("</section>") + "</section>".length);
      expect(afterHero.indexOf('<section'), route).toBeGreaterThanOrEqual(0);
      expect(afterHero.slice(afterHero.indexOf("<section"), afterHero.indexOf("<section") + 900), route).toContain("Sample document");
    }
  });
});

describe("PR-6: the band fails closed", () => {
  const sample = personaSample("finance");
  // A mutable view of a sample, for the cases below: the real data is frozen `as const`.
  type Tamper = { highlights: { regionId: string; excerpt: string; page: number; bbox1000: number[]; crop: { file: string } }[] };
  const tampered = (change: (s: Tamper) => void): PersonaSample => {
    const copy = structuredClone(sample) as unknown as Tamper;
    change(copy);
    return copy as unknown as PersonaSample;
  };

  it("throws for a route with no sample, instead of rendering nothing", () => {
    expect(() => renderToStaticMarkup(createElement(PersonaEvidenceBand, { route: "/research" }))).toThrow("persona_band_route_has_no_sample");
    expect(() => renderToStaticMarkup(createElement(PersonaEvidenceBand, { route: "/nowhere" }))).toThrow("persona_band_route_has_no_sample");
  });

  it("throws when the sample has no highlight", () => {
    expect(() => personaBandView(tampered((s) => { s.highlights = []; }))).toThrow("persona_band_no_highlight");
  });

  it("throws when a highlight names a region the compiler did not read", () => {
    expect(() => personaBandView(tampered((s) => { s.highlights[0]!.regionId = "northvale-q3-2026-10q-excerpt-p9-r9"; }))).toThrow("persona_band_highlight_region_missing");
  });

  it("throws when a highlight's words, page or box differ from the region's", () => {
    for (const change of [
      (s: Tamper) => { s.highlights[0]!.excerpt += " edited"; },
      (s: Tamper) => { s.highlights[0]!.page = 2; },
      (s: Tamper) => { s.highlights[0]!.bbox1000 = [10, 10, 20, 20]; },
    ]) {
      expect(() => personaBandView(tampered(change))).toThrow("persona_band_highlight_differs_from_its_region");
    }
  });

  it("throws when the crop is missing", () => {
    expect(() => personaBandView(tampered((s) => { s.highlights[0]!.crop.file = ""; }))).toThrow("persona_band_highlight_crop_missing");
  });

  it("throws when the document has no raster licence row, or its row is not a synthetic fixture", () => {
    expect(() => personaBandView(sample, [])).toThrow("persona_band_no_raster_licence");
    const row = SOURCE_LICENSES.find((r) => r.id === sample.document.documentId)!;
    expect(row.kind).toBe("synthetic-fixture");
    expect(row.assetClass).toBe("synthetic-sample");
    for (const bad of [{ kind: "public-source" as const }, { assetClass: "source-evidence" as const }, { license: "unreviewed" }]) {
      expect(() => personaBandView(sample, [{ ...row, ...bad }]), JSON.stringify(bad)).toThrow("persona_band_licence_is_not_a_synthetic_fixture");
    }
  });

  it("holds all three real samples to the same checks", () => {
    for (const s of PERSONA_SAMPLES) expect(personaBandView(s).entries).toHaveLength(s.highlights.length);
  });
});

/*
  Markets redesign pass (presentation only): the persona band's entry rules, read as source. The question is
  lead-sized so the crop and the document's own words are what the eye lands on; the divider between entries is
  the quiet dark rule, not the light control edge; the document's figures set in tabular numerals; and a crop
  link's target is as wide as its text, not the whole entry.
*/
describe("the persona band's presentation rules", () => {
  const css = stripComments(readFileSync(join(root, "components/v34/bands/evidence-band.module.css"), "utf8"));
  const rule = (selector: string) => new RegExp(`(?:^|\\n)\\s*\\.${selector}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

  it("sets the question at lead size, not at heading size", () => {
    expect(rule("question")).toMatch(/font-size:\s*var\(--v34-lead\)/);
    expect(rule("question")).not.toMatch(/--v34-h3/);
  });

  it("divides entries with the quiet dark rule, and keeps the light edge for the label chips", () => {
    expect(rule("entry")).toMatch(/border-top:\s*1px solid var\(--v34-band-rule, var\(--v34-rule-dark\)\)/);
    expect(rule("label")).toMatch(/border:\s*1px solid var\(--v34-band-muted, var\(--v34-on-dark-muted\)\)/);
  });

  it("sets the document's words in tabular numerals", () => {
    expect(rule("words")).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });

  it("keeps a crop link's target as wide as its text and at least 44px tall", () => {
    expect(rule("open")).toMatch(/justify-self:\s*start/);
    expect(rule("open")).toMatch(/min-height:\s*44px/);
  });

  /*
    Shared measure and figures (presentation only): prose that a shared component sets is held to about 72
    characters a line (56ch in the V34 face, where 1ch is 0.625em), and the digit columns of the corpus stats
    and the table cells are tabular. The caption and description are wrapped boxes, so the cap sits on the box
    and never narrows a flex or grid track.
  */
  it("holds shared captions, words and tool descriptions to 56ch and sets shared figures tabular", () => {
    const sheet = (path: string) => stripComments(readFileSync(join(root, "components/v34", path), "utf8"));
    // every block that starts with the class, so a grouped selector sharing the name cannot hide the one that sets the property
    const ruleOf = (path: string, selector: string) => [...sheet(path).matchAll(new RegExp(`(?:^|\\n)\\s*\\.${selector}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]).join("\n");
    for (const [path, selector] of [["ui/figure.module.css", "caption"], ["ui/proof-surface.module.css", "caption"], ["ui/tool-list.module.css", "description"], ["bands/evidence-band.module.css", "words"]]) {
      expect(ruleOf(path, selector), `${path} .${selector}`).toMatch(/max-width:\s*56ch/);
      expect(ruleOf(path, selector), `${path} .${selector}`).not.toMatch(/(?:^|[;\s])(?:width|flex-basis|flex|grid-column):/);
    }
    expect(ruleOf("ui/corpus-stats.module.css", "value")).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(ruleOf("ui/scroll-table.module.css", "cell")).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });
});

/*
  The count the overhaul reports (a route counts when its body file imports AND renders the band component):
  A, evidence trace, is EvidenceBand or PersonaEvidenceBand, except on the two routes that have their own
  domain proof card (S03), where it is that card and only that card; D, set-up and assurance, is CompileBand.
  /connect and /solutions left D when each got its own drawing (routes-connect and routes-solutions hold those).
*/
describe("route band count: archetypes A and D", () => {
  const body = (key: string) => readFileSync(join(root, "components/v34/routes", key, `${key}.tsx`), "utf8");
  const renders = (key: string, names: string[]) => names.some((n) => new RegExp(`import \\{[^}]*\\b${n}\\b[^}]*\\} from`).test(body(key)) && new RegExp(`<${n}\\b`).test(body(key)));
  const A = ["markets", "trading", "realestate", "personal", "creators"];
  const DOMAIN_PROOF = { research: "ClaimTrace", engineering: "ControlRevisionDiff" };
  const D = ["enterprise", "developers", "security", "changes", "evidence"];

  it("renders each domain route's own proof card, and no evidence band there", () => {
    for (const [key, card] of Object.entries(DOMAIN_PROOF)) {
      expect(renders(key, [card]), `${key} renders ${card}`).toBe(true);
      const others = [...Object.values(DOMAIN_PROOF).filter((name) => name !== card), "EvidenceBand", "PersonaEvidenceBand"];
      expect(renders(key, others), `${key} renders only ${card}`).toBe(false);
    }
  });

  it("renders the evidence band on every other A route and the compile band on every D route", () => {
    expect(A.filter((key) => !renders(key, ["EvidenceBand", "PersonaEvidenceBand"]))).toEqual([]);
    expect(D.filter((key) => !renders(key, ["CompileBand"]))).toEqual([]);
  });
});
