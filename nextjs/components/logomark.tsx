import mark from "@/lib/brand-mark.json";

/**
 * The page-seal mark: a dark green sheet with its bottom-right corner cut at 45 degrees, holding a
 * lime T whose outer corners are chamfered at the same 45 degrees.
 *
 * The mark adopted on 2026-12-12 (`deliverables/tavonel_symbol_v2_2.svg`) replaces the V34
 * blueprint tile. The sheet reads as a page, the cut corner as the folded page that carries its
 * provenance, and the T as the compiled result; the fold and the T share one 45 degree angle, so
 * the seal has a single angular language instead of a rounded tile with a straight monogram.
 *
 * This is that geometry as inline SVG so it scales to the header, footer, workspace and
 * empty-state sizes without a second drawing. `size` is the sheet's layout box; the sheet is drawn
 * inside 3 of the 32 units, so nothing is clipped and no transform is needed. `lib/brand-mark.json`
 * is the one source `public/icon.svg`, the favicons, the apple icon and the share cards are drawn
 * from.
 *
 * Both colours are fixed, not `currentColor`: the lime T sits on the deep green sheet on a paper
 * header and on a dark ground alike, so there is no inverse to define.
 *
 * Decorative by default, because the wordmark sits beside it. Pass `label` where it stands alone.
 */
export default function Logomark({ size = 24, label, className }: { size?: number; label?: string; className?: string }) {
  const { sheet, letter } = mark;
  return (
    <svg
      className={className ? `logomark ${className}` : "logomark"}
      viewBox={mark.viewBox}
      width={size}
      height={size}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <path d={sheet.d} fill={sheet.fill} />
      <path d={letter.d} fill={letter.fill} />
    </svg>
  );
}
