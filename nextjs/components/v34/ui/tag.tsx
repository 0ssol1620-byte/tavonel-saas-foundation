import s from "./tag.module.css";

/**
 * The labels a thing carries so a reader knows what it is. A tag names the object a reader has to
 * know about (a sample, a walkthrough, a corpus), never the medium it is drawn in. A genre word for
 * a drawing or a picture is not a kind, so a route cannot pass one.
 */
export const TAG_KINDS = [
  "Sample",
  "Reference walkthrough",
  "Storyboard",
  "Public reference corpus",
  "Configuration steps",
] as const;

export type TagKind = (typeof TAG_KINDS)[number];

export function Tag({ kind }: { kind: TagKind }) {
  return <span className={s.tag}>{kind}</span>;
}
