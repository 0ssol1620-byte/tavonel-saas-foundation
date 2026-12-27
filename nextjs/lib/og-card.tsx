/*
  T1-008 / G1-028 / G2-027 -- one card design, one file, a per-page title.

  Every sitemap page but three shared a single defect: the page declares
  `openGraph: { url: "/x" }`, and a `metadata.openGraph` object declared by a page *replaces* the
  one it inherits rather than merging into it, so the root `app/opengraph-image.tsx` reached `/`
  and nothing else. Seventeen trust, pricing and docs URLs unfurled as a bare line of text in
  Slack, LinkedIn and iMessage -- the places this product is actually passed around.

  The mechanism is Next's own file convention rather than a URL written into each page's metadata,
  for one reason that decides it: `mergeStaticMetadata` runs *after* the page's own metadata at
  the same route segment and fills `openGraph.images` when the page did not set it
  (`next/dist/lib/metadata/resolve-metadata.js`). So an `opengraph-image.tsx` beside a page.tsx
  wins without the page.tsx being touched -- which is what lets this land without a diff in five
  other lanes' files. Next also mirrors the image into `twitter:image`, writes `twitter:image:alt`
  from the same `alt`, and lifts the card to `summary_large_image` on its own. That mirror is why
  no page declares `twitter` metadata: a page-level `twitter.images` without the card's `alt`
  would drop `twitter:image:alt`, so the OG card alt is the single source for both tags.

  What each of those files is allowed to be is the other half: three lines, re-exporting `alt`,
  `size` and `contentType` from here and calling `ogCard(...)` for its own title. No page gets its
  own layout, its own colours or its own second copy of the wordmark, because a share card that
  drifts per page is how a site ends up with fourteen different logos.

  No claim appears on a card that its page does not make. The title and the line under it are the
  page's own title and its own description, shortened by hand where a description does not fit --
  never a new sentence written for the card.
*/
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ImageResponse } from "next/og";

import { BRAND_LINE } from "./site-navigation";
import mark from "./brand-mark.json";

export const alt = `TAVONEL share card — ${BRAND_LINE.descriptor}`;

/*
  A per-route alt. Next reads `alt` as a plain export of each opengraph-image file and puts it in
  `og:image:alt`; the generic line above is what every route used to share. The card's own title is
  already on the image, so the alt names it instead of repeating one sentence 74 times. Each file
  calls this with the same title it hands to `ogCard`, so the picture and its description cannot
  drift apart. The two dynamic segments (`/docs/[section]`, `/solutions/[slug]`) still share the
  generic one: `alt` cannot read route params without `generateImageMetadata`, which moves the
  image URL.
*/
export function ogAlt(title: string): string {
  return `TAVONEL share card: ${title}`;
}
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const GROUND = "#08090A";
const INK = "#EDEAE4";
const MID = "#9AA3A8";
const VERIFIED = "#7BE0BE";
const HAIRLINE = "rgba(237, 234, 228, 0.16)";

/*
  TRUST-09 / VIS-51. The entry card carries the product, not a description of it.

  `/` is the one URL that gets pasted into a channel by someone who has never seen the product, so
  its card is a screenshot slot: `/explore`'s evidence view at 1440, the filing page with the region
  the compiler read outlined on it, and beside it the passage that region produced. It is a crop of
  a real render (`reports/landing-0918/frames-2/verify-1440.png`, x 1450 y 530, 1244 x 910,
  resampled to 660 x 483) and never a drawing of one.

  It is read off disk into a data URI rather than fetched. Satori resolves `<img src>` before it
  lays out, so an absolute URL would make the card for `/` depend on the origin being up and on
  itself, which is exactly the moment a cold deploy cannot satisfy. A missing file throws here
  rather than unfurling a card with a hole in it.

  S56: beside the frame the card carries a hook, proof counts and the trial line. Each is something
  `/` prints, with its condition on the card. The words are the caller's (`app/opengraph-image.tsx`,
  where the copy guards read them); this file only lays them out.
*/
const FRAME = { width: 660, height: 483, left: 556, top: 44 } as const;
const EDGE = 56;
const COLUMN = FRAME.left - EDGE - 36; // the card's padding, then the gutter before the frame.
/* The brand signal: `--v34-d-signal`, and the letter fill in `brand-mark.json`. */
const MINT = "#6CF4C3";

let frameUri: string | undefined;
function evidenceFrame(): string {
  frameUri ??= `data:image/png;base64,${readFileSync(
    join(process.cwd(), "public", "og", "evidence-frame.png"),
  ).toString("base64")}`;
  return frameUri;
}

/*
  The page-seal mark, drawn from `lib/brand-mark.json` -- the same geometry as
  `components/logomark.tsx`, `public/icon.svg` and the apple icon. The V34 blueprint tile (UI-C)
  and LOCUS before it are superseded by the page seal adopted 2026-12-12; BQ-008's rule stands:
  one mark, one geometry.

  `px` is the sheet's own size, as the component's `size` is. The mark is drawn inside its
  `viewBox` with no overhang and no transform, so a card can size it directly.
*/
export function OgLogomark({ size: px = 48 }: { size?: number }) {
  const { sheet, letter } = mark;
  return (
    <svg width={px} height={px} viewBox={mark.viewBox}>
      <path d={sheet.d} fill={sheet.fill} />
      <path d={letter.d} fill={letter.fill} />
    </svg>
  );
}

/**
 * The card for one page.
 *
 * `title` is the page's own name, not its `<title>`: the " — TAVONEL" suffix every page carries is
 * already said by the wordmark in the corner, and repeating it costs the line that has the least
 * room. `summary` is the sentence under it; pass the page's description, or a shortened form of it
 * when the full one runs past two lines at 28px.
 */
export function renderOgCard(title: string, summary: string) {
  return new ImageResponse(
      (
        <div
          style={{
            width: "100%",
            height: "100%",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            background: GROUND,
            padding: 72,
            fontFamily: "sans-serif",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <OgLogomark size={48} />
            <div style={{ display: "flex", fontSize: 22, letterSpacing: 5, color: MID }}>TAVONEL</div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 24, width: 1000 }}>
            {/*
              One flex line, wrapped by the renderer rather than broken by hand: these titles are
              two to five words and a hand break would be wrong for most of them.
            */}
            <div style={{ display: "flex", fontSize: title.length > 34 ? 48 : 68, lineHeight: 1.12, color: INK, letterSpacing: -1.5, maxWidth: 1000 }}>
              {title}
            </div>
            <div style={{ display: "flex", width: 96, height: 3, background: VERIFIED }} />
            <div style={{ display: "flex", fontSize: 26, lineHeight: 1.5, color: MID, maxWidth: 940 }}>
              {summary}
            </div>
          </div>
        </div>
      ),
      size,
    );
}

/**
 * The same card as a Next `opengraph-image` default export, for the segments whose title is known
 * at author time. A dynamic segment calls `renderOgCard` directly with the record it resolves.
 */
export function ogCard(title: string, summary: string) {
  return function OpengraphImage() {
    return renderOgCard(title, summary);
  };
}

export type EntryCard = {
  /** The headline, broken by hand: it is one fixed sentence. The last line is drawn in mint. */
  headline: readonly string[];
  proofs: readonly { figure: string; label: string }[];
  /** The condition the proof figures were measured under. */
  condition: string;
  footer: string;
};

/** The card for `/`: hook and proof on the left, the evidence frame on the right, one footer line. */
export function renderEntryCard({ headline, proofs, condition, footer }: EntryCard) {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: GROUND, fontFamily: "sans-serif" }}>
        {/*
          Sixteen pixels off the right edge, and the passage inside it runs off its own bottom: a
          window on something still running rather than a screenshot centred in a mat. The root
          clips the overhang. The PNG is written at the exact size it is drawn at, so its text
          stays as sharp as the source render was.
        */}
        <div
          style={{
            position: "absolute",
            left: FRAME.left,
            top: FRAME.top,
            display: "flex",
            overflow: "hidden",
            borderRadius: 10,
            border: `1px solid ${HAIRLINE}`,
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- Satori is not a browser and has
              no `next/image`: `<img>` is the only element it resolves a source from, and the
              source here is a data URI it decodes in-process. */}
          <img src={evidenceFrame()} width={FRAME.width} height={FRAME.height} alt="" />
        </div>

        <div style={{ position: "absolute", left: EDGE, top: 44, display: "flex", alignItems: "center", gap: 16 }}>
          <OgLogomark size={48} />
          <div style={{ display: "flex", fontSize: 22, letterSpacing: 5, color: MID }}>TAVONEL</div>
        </div>

        <div style={{ position: "absolute", left: EDGE, top: 122, width: COLUMN, display: "flex", flexDirection: "column" }}>
          {headline.map((line, index) => (
            <div
              key={line}
              style={{ display: "flex", fontSize: 58, lineHeight: 1.1, letterSpacing: -2, color: index === headline.length - 1 ? MINT : INK }}
            >
              {line}
            </div>
          ))}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10, marginTop: 26 }}>
            {proofs.map(({ figure, label }) => (
              <div
                key={label}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  padding: "7px 16px",
                  borderRadius: 8,
                  border: "1px solid rgba(108, 244, 195, 0.42)",
                  background: "rgba(108, 244, 195, 0.08)",
                }}
              >
                <div style={{ display: "flex", fontSize: 26, color: MINT }}>{figure}</div>
                <div style={{ display: "flex", fontSize: 21, color: INK }}>{label}</div>
              </div>
            ))}
          </div>
          <div style={{ display: "flex", fontSize: 16, color: MID, marginTop: 14 }}>{condition}</div>
        </div>

        <div
          style={{
            position: "absolute",
            left: 0,
            bottom: 0,
            width: "100%",
            height: 76,
            display: "flex",
            alignItems: "center",
            gap: 14,
            padding: `0 ${EDGE}px`,
            borderTop: `1px solid ${HAIRLINE}`,
            background: GROUND,
            fontSize: 25,
            color: INK,
          }}
        >
          <div style={{ display: "flex", width: 12, height: 12, borderRadius: 6, background: MINT }} />
          <div style={{ display: "flex" }}>{footer}</div>
        </div>
      </div>
    ),
    size,
  );
}
