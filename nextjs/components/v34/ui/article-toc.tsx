import s from "./article-toc.module.css";

export interface TocItem {
  readonly id: string;
  readonly text: string;
}

/** One fragment id per heading, in order. A repeated heading gets a counter so no id is used twice. */
export function headingIds(texts: readonly string[]): TocItem[] {
  const used = new Set<string>();
  return texts.map((text) => {
    const base = `s-${text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "section"}`;
    let id = base;
    for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
    used.add(id);
    return { id, text };
  });
}

/** "On this page": numbered fragment links. They work with no script. */
export function ArticleToc({ items, className }: { items: readonly TocItem[]; className?: string }) {
  return (
    <nav className={className ? `${s.toc} ${className}` : s.toc} aria-label="On this page">
      <p className={s.label} aria-hidden="true">On this page</p>
      <ol className={s.list}>
        {items.map((item, index) => (
          <li key={item.id} className={s.item}>
            <a className={s.link} href={`#${item.id}`}>
              <span className={s.number} aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
              <span className={s.text}>{item.text}</span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** A reading progress line drawn by CSS scroll timelines. Where they are missing it stays empty. */
export function ReadProgress() {
  return <div className={s.progress} aria-hidden="true" />;
}
