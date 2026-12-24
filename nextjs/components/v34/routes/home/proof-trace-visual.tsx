/* eslint-disable @next/next/no-img-element -- committed renders of the cited regions, sized by their own width and height */
import { ProofSurface } from "@/components/v34/ui/proof-surface";
import type { appleBridge } from "@/lib/v34/home-benchmarks";
import { PROOF_TRACE } from "./home-content";
import home from "./home.module.css";
import s from "./proof-trace-visual.module.css";

type Bridge = ReturnType<typeof appleBridge>;
type Filing = Bridge["filings"][number];

/**
 * The two statements of one figure, side by side. Every picture is the committed crop of the cited
 * region: the readout is that file magnified on the figure, the frame is the whole of it, and the
 * enlarged view is a native popover, so no script ships. The mint mark sits where the committed
 * PDF's text layer puts the figure (lib/v34/home-benchmarks.ts).
 */
export function ProofTraceVisual({ filings, link }: { filings: Bridge["filings"]; link: string }) {
  const [first, second] = filings;
  return (
    <div className={s.instrument}>
      <Card filing={first!} side={s.left!} />
      <p className={s.bridge} data-proof-bridge="">
        <span className={s.bridgeLabel}>{link}</span>
      </p>
      <Card filing={second!} side={s.right!} />
    </div>
  );
}

function Card({ filing, side }: { filing: Filing; side: string }) {
  const { crop, mark, lens } = filing;
  const zoomId = `proof-zoom-${filing.id}`;
  const alt = `${filing.name}, page ${filing.page}: the cited region stating ${filing.figure}`;
  return (
    <div className={`${s.card} ${side}`} data-locator="">
      <div className={s.head}>
        <p className={s.kicker}>{filing.name}</p>
        <p className={s.figure}>{filing.figure}</p>
        <p className={s.note}>{filing.note}</p>
      </div>
      <div className={s.evidence}>
        <ProofSurface
          assetClass="source-evidence"
          evidence={{ source: filing.file, page: filing.page, bbox1000: filing.bbox1000, coordinateSpace: "bbox1000" }}
          source={{ world: filing.documentId, digest: filing.sourceSha256.replace("sha256:", ""), origin: "public-source" }}
          caption={`${filing.name} · ${filing.representation}`}
        >
          {/* The figure, magnified from the same file. */}
          <div className={s.lens} aria-hidden="true" style={{ aspectRatio: lens.aspectRatio }}>
            <img className={s.lensImg} src={crop.file} width={crop.width} height={crop.height} style={lens.image} alt="" loading="lazy" decoding="async" />
          </div>
          <button type="button" className={s.stage} popoverTarget={zoomId} aria-label={`Enlarge the cited region of the ${filing.name}`}>
            <span className={s.plate} style={{ transformOrigin: mark.origin }}>
              <img className={s.cropImg} src={crop.file} width={crop.width} height={crop.height} alt={alt} loading="lazy" decoding="async" />
              <span className={s.mark} style={mark.box} aria-hidden="true" data-proof-mark="" />
            </span>
            <span className={s.hint} aria-hidden="true">Enlarge</span>
          </button>
          <div id={zoomId} popover="auto" className={s.zoom} role="dialog" aria-label={alt}>
            <div className={s.zoomBar}>
              <p className={s.zoomTitle}>{filing.name} · page {filing.page}</p>
              <button type="button" className={s.zoomClose} popoverTarget={zoomId} popoverTargetAction="hide">Close</button>
            </div>
            <div className={`${s.lens} ${s.zoomLens}`} aria-hidden="true" style={{ aspectRatio: lens.aspectRatio }}>
              <img className={s.lensImg} src={crop.file} width={crop.width} height={crop.height} style={lens.image} alt="" loading="lazy" decoding="async" />
            </div>
            <div className={s.zoomScroll} tabIndex={0}>
              <span className={s.zoomPlate}>
                <img className={s.cropImg} src={crop.file} width={crop.width} height={crop.height} alt={alt} loading="lazy" decoding="async" />
                <span className={s.mark} style={mark.box} aria-hidden="true" />
              </span>
            </div>
          </div>
        </ProofSurface>
      </div>
      <a className={`${home.sourceLink} ${s.open}`} href={filing.href} target="_blank" rel="noopener noreferrer">{PROOF_TRACE.openLabel} →</a>
    </div>
  );
}
