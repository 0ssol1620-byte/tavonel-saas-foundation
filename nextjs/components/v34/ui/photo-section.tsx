import { Figure } from "./figure";
import { surfaceClass } from "./surface";
import s from "./photo-section.module.css";

/**
 * The five concept photographs of the V34 blueprint (kit/ASSET_PROVENANCE.md), one per route, each in
 * the band the blueprint puts between the hero and the body. The files, their sizes and their hashes
 * are public/art/MANIFEST.json; lib/v34/blueprint-art.test.ts holds this table to it. `width` and
 * `height` are the intrinsic size of the full file; the -960 file is the same picture at 960 wide.
 * There is no genre pill on these: the caption carries the disclosure ("Original concept artwork.").
 * A plain img on purpose: the files are already sized, so the image optimiser has nothing to add.
 */
export const PHOTOS = {
  personal: {
    alt: "A desk by a window with a notebook, a folded city ticket, a paper calendar, a ceramic cup and a small stack of books",
    caption: "Memory that belongs to you. Original concept artwork.",
  },
  creators: {
    alt: "A writer's tabletop with handwritten manuscript pages, small storyboard prints, an open book and colour swatches",
    caption: "Keep the story coherent. Original concept artwork.",
  },
  realestate: {
    alt: "A fictional aerial view of fields and restrained buildings at the edge of a town, with a translucent parcel outline",
    caption: "The context around a property. Original concept artwork.",
  },
  research: {
    alt: "An open research notebook and an astronomical imaging print on an ivory table, with a magnifying glass over the print",
    caption: "Find what the answer leaves out. Original concept artwork.",
  },
  trading: {
    alt: "A dark desk with printed filings and a transparent timeline ruler laid across them",
    caption: "The information behind the price. Original concept artwork.",
  },
} as const;

export type PhotoName = keyof typeof PHOTOS;

export const PHOTO_WIDTH = 1279;
export const PHOTO_HEIGHT = 720;

export function PhotoSection({ name }: { name: PhotoName }) {
  const { alt, caption } = PHOTOS[name];
  return (
    <section className={`${surfaceClass("paper")} ${s.band}`}>
      <div className={s.shell}>
        <Figure
          framed={false}
          caption={caption}
          art={(
            // eslint-disable-next-line @next/next/no-img-element -- committed, pre-sized static file; the optimiser would only add a billable hop
            <img
              className={s.photo}
              src={`/art/${name}.webp`}
              srcSet={`/art/${name}-960.webp 960w, /art/${name}.webp ${PHOTO_WIDTH}w`}
              sizes="(min-width: 1332px) 1260px, calc(100vw - 36px)"
              width={PHOTO_WIDTH}
              height={PHOTO_HEIGHT}
              alt={alt}
              loading="lazy"
              decoding="async"
            />
          )}
        />
      </div>
    </section>
  );
}
