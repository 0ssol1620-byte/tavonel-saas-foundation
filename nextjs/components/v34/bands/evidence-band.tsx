import RegionHighlight from "@/components/evidence/region-highlight";
import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { Section } from "@/components/v34/ui/section";
import { surfaceClass, type V34Surface } from "@/components/v34/ui/surface";
import { exploreSampleWorld } from "@/lib/explore-sample";
import { isSourceRegionBox } from "@/lib/source-region-box";
import { personaSampleForRoute, type PersonaId, type PersonaSample } from "@/lib/v34/persona-samples";
import { LICENSE_ALLOWLIST, SOURCE_LICENSES, type SourceLicense } from "@/lib/v34/source-licenses";
import s from "./evidence-band.module.css";

/*
  The evidence band: one real page of the public sample World, with the regions the World read out of it
  drawn on it and listed beside it, inside the ProofSurface contract. Server component: sampleEvidencePage()
  and the provenance line read the committed World and corpus from disk.

  What it is, and what it is not. The page is a filing of the public sample World (an Apple SEC filing).
  It shows HOW a record points to a region of its source. It is NOT evidence for any record on the page
  that mounts it, and the caption says so; nothing here relates it to another page's records.

  Rules it keeps:
    - The first region is the selected one in the server render (RegionHighlight owns selection), so the
      excerpt, locator and the box on the page are one record, and the locator below the frame names that
      same region's box.
    - The region list is expanded (no <details>): `progressiveIndex` stays false.
    - The page image is the committed WebP raster RegionHighlight draws; this file draws no image of its own.
    - Mobile: the page and its percent-positioned boxes scale together inside the band (width: 100%), and
      the list rows keep RegionHighlight's 44px floor. Nothing is cropped, because a CSS crop would detach
      the boxes from the page, and a region crop cannot follow RegionHighlight's selection without forking it.
    - The connector is decorative CSS (evidence-band.module.css), aria-hidden, and takes no space.
*/

export function EvidenceBand() {
  const view = sampleEvidencePage();
  const first = view.regions[0]!;
  // The compiler records a digest as "sha256:<hex>"; the contract takes the bare 64-hex digest of the same bytes.
  const digest = view.source.digest.replace(/^sha256:/, "");
  const licence = SOURCE_LICENSES.find((row) => row.id === view.source.filename && row.use === "raster");
  if (!licence) throw new Error(`evidence_band_source_has_no_raster_licence: ${view.source.filename}`);
  const regions = view.regions.length;
  const caption = `${licence.attribution} Page ${view.source.page} of ${view.source.pageCount}, ${view.source.filename} (${view.source.qualifier}): ${regions} evidence ${regions === 1 ? "region" : "regions"} read out of it by the public sample World. It shows how a record points to its source; it is not evidence for the records on this page.`;

  return (
    <div className={s.band} data-evidence-band="">
      <ProofSurface
        assetClass="source-evidence"
        source={{ world: exploreSampleWorld.world.id, digest, origin: "public-source" }}
        evidence={{ source: view.source.filename, page: view.source.page, bbox1000: first.bbox1000, coordinateSpace: "bbox1000" }}
        caption={caption}
      >
        <div className={s.stage}>
          <RegionHighlight view={view} />
          <span className={s.connector} aria-hidden="true" />
        </div>
      </ProofSurface>
    </div>
  );
}

/*
  The persona band (PR-6): one of the three invented sample documents of D5 (lib/v34/persona-samples.ts) on the
  route that carries it. A filing page, a lease abstract or a page of household notes, shown as what the compiler
  read out of it: each question beside the document's own words and the crop of the page region they came from.

  What it is not. It is not RegionHighlight: that component is shared, client-side and links every region to
  /explore, which opens the Apple World only, so a persona region would open the wrong one. This band is a server
  component with no selector state and no client script; its weight is the lazy WebP crops.

  Rules it keeps:
    - Fail closed. A route with no sample, a sample with no highlight, a highlight whose region is not among the
      compiled regions or differs from it, or a document whose licence row is not a synthetic fixture on the raster
      allowlist throws; nothing renders an empty band.
    - Every word and figure on it is data: the question, the region text (unedited) and the box as measured. No
      copy in this file carries a number.
    - The frame is a synthetic-sample ProofSurface, so the in-frame label travels with any crop of the page. The
      document's digest is the sha256 the generator pins (the PDF itself is not committed); the committed rasters
      are hashed in lib/v34/persona-samples.test.ts.
    - No box is drawn over a page and none is typed: the crop is the evidence and the locator is `bbox1000` as read.
*/

const PERSONA_COPY: Readonly<Record<PersonaId, { title: string; kind: string }>> = Object.freeze({
  finance: { title: "A figure, traced to its page.", kind: "filing" },
  property: { title: "A clause, traced to its page.", kind: "lease abstract" },
  personal: { title: "A note, traced to its page.", kind: "notes" },
});

export type PersonaBandEntry = Readonly<{
  key: string;
  question: string;
  excerpt: string;
  page: number;
  bbox1000: readonly [number, number, number, number];
  crop: Readonly<{ file: string; width: number; height: number }>;
}>;

export type PersonaBandView = Readonly<{
  persona: PersonaId;
  documentId: string;
  title: string;
  digest: string;
  entries: readonly PersonaBandEntry[];
  pages: readonly Readonly<{ page: number; file: string }>[];
}>;

/** What the band shows for one sample, after checking it against the regions the compiler read and the licence row. */
export function personaBandView(sample: PersonaSample, licences: readonly SourceLicense[] = SOURCE_LICENSES): PersonaBandView {
  const id = sample.document.documentId;
  const licence = licences.find((row) => row.id === id && row.use === "raster");
  if (!licence) throw new Error(`persona_band_no_raster_licence: ${id}`);
  if (licence.kind !== "synthetic-fixture" || licence.assetClass !== "synthetic-sample" || !LICENSE_ALLOWLIST.includes(licence.license)) {
    throw new Error(`persona_band_licence_is_not_a_synthetic_fixture: ${id}`);
  }
  // widened from the data's literal tuple, so a sample cut down to nothing is a runtime case the compiler cannot rule out
  const highlights: readonly PersonaSample["highlights"][number][] = sample.highlights;
  if (highlights.length === 0) throw new Error(`persona_band_no_highlight: ${id}`);
  const entries = highlights.map((highlight): PersonaBandEntry => {
    const at = `${id}:${highlight.key}`;
    const region = sample.input.regions.find((candidate) => candidate.regionId === highlight.regionId);
    if (!region) throw new Error(`persona_band_highlight_region_missing: ${at}`);
    if (region.text !== highlight.excerpt || region.pageNumber1 !== highlight.page || region.bbox1000.join() !== highlight.bbox1000.join()) {
      throw new Error(`persona_band_highlight_differs_from_its_region: ${at}`);
    }
    if (!isSourceRegionBox(highlight.bbox1000)) throw new Error(`persona_band_highlight_box_invalid: ${at}`);
    if (!sample.document.pages.some((page) => page.page === highlight.page)) throw new Error(`persona_band_highlight_page_missing: ${at}`);
    if (!highlight.crop.file || !(highlight.crop.width > 0) || !(highlight.crop.height > 0)) throw new Error(`persona_band_highlight_crop_missing: ${at}`);
    const { key, question, excerpt, page, bbox1000, crop } = highlight;
    return { key, question, excerpt, page, bbox1000, crop: { file: crop.file, width: crop.width, height: crop.height } };
  });
  return {
    persona: sample.persona,
    documentId: id,
    title: sample.document.title,
    digest: sample.document.sha256.replace(/^sha256:/, ""),
    entries,
    pages: sample.document.pages.map(({ page, file }) => ({ page, file })),
  };
}

/**
 * The band of the route at `route` (its registry path); a route without a sample throws.
 * `surface` is the section ground the route stands on: light today, deep once the route flips.
 * On deep the heading and lead take the deep ink and the frame sits in a nestedLight inset,
 * because the crops and the quoted words are the raw-evidence surface; the frame itself
 * inherits the deep panel through --v34-band-* like every other band.
 */
export function PersonaEvidenceBand({ route, surface = "light" }: { route: string; surface?: V34Surface }) {
  const sample = personaSampleForRoute(route);
  if (!sample) throw new Error(`persona_band_route_has_no_sample: ${route}`);
  const view = personaBandView(sample);
  const copy = PERSONA_COPY[view.persona];
  return (
    <Section
      surface={surface}
      eyebrow="Sample document"
      title={copy.title}
      lead={`Each question is paired with the passage that answers it, quoted from the ${copy.kind} as written, beside the crop of the page region it was read from.`}
    >
      <div className={s.persona} data-persona-band={view.persona}>
        <div className={surface === "deep" ? `${surfaceClass("nestedLight")} ${s.inset}` : undefined}>
          <ProofSurface
            assetClass="synthetic-sample"
            source={{ world: view.documentId, digest: view.digest, origin: "public-source" }}
            caption={`Sample document: ${view.title}. Invented for this demo.`}
          >
            <div className={s.personaStage}>
              <p className={s.docTitle}>{view.title}</p>
              <p className={s.labels}>
                <span className={s.label}>Sample document</span>
                <span className={s.label}>Invented for this demo</span>
              </p>
              <ol className={s.entries}>
                {view.entries.map((entry) => (
                  <li key={entry.key} className={s.entry} data-persona-entry={entry.key}>
                    <h3 className={s.question}>{entry.question}</h3>
                    {/* eslint-disable-next-line @next/next/no-img-element -- a committed, hashed WebP crop with its own width and height; the loader would re-encode it. */}
                    <img
                      className={s.crop}
                      src={entry.crop.file}
                      width={entry.crop.width}
                      height={entry.crop.height}
                      alt={`Crop of page ${entry.page} of the sample document, showing the passage quoted beside it.`}
                      loading="lazy"
                      decoding="async"
                    />
                    <blockquote className={s.words} data-derived="1">{entry.excerpt}</blockquote>
                    <p className={s.locator} data-derived="1">
                      page {entry.page} · region {entry.bbox1000.join(", ")} · per mille of the page
                    </p>
                    <a className={s.open} href={entry.crop.file} target="_blank" rel="noopener noreferrer">
                      Open this crop at full size<span className={s.visuallyHidden}> (opens in a new tab)</span>
                    </a>
                  </li>
                ))}
              </ol>
              <p className={s.pages}>
                {view.pages.map((page) => (
                  <a key={page.page} className={s.open} href={page.file} target="_blank" rel="noopener noreferrer">
                    Read page {page.page} of the sample document<span className={s.visuallyHidden}> (opens in a new tab)</span>
                  </a>
                ))}
              </p>
            </div>
          </ProofSurface>
        </div>
      </div>
    </Section>
  );
}
