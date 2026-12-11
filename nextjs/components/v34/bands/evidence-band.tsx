import RegionHighlight from "@/components/evidence/region-highlight";
import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { exploreSampleWorld } from "@/lib/explore-sample";
import { SOURCE_LICENSES } from "@/lib/v34/source-licenses";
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
