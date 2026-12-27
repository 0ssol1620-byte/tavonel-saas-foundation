import Link from "next/link";
import type { Route } from "next";
import type { Crop } from "./nasa-r30-sources";
import s from "./evidence-pair.module.css";

function Panel({ crop }: { crop: Crop }) {
  return (
    <figure className={s.panel}>
      <p className={s.heading}>{crop.heading}</p>
      <a className={s.plate} href={crop.file} target="_blank" rel="noopener noreferrer" aria-label={`Open the crop: ${crop.heading} (opens in a new tab)`}>
        {/* eslint-disable-next-line @next/next/no-img-element -- a fixed crop of a scanned page, served as cut */}
        <img className={s.image} src={crop.file} width={crop.width} height={crop.height} alt={crop.alt} decoding="async" />
        {crop.marks.map((mark) => (
          <span key={mark.tone} aria-hidden="true" className={s[mark.tone]}
            style={{ left: `${mark.left}%`, top: `${mark.top}%`, width: `${mark.width}%`, height: `${mark.height}%` }} />
        ))}
      </a>
      <figcaption className={s.caption}>{crop.caption}</figcaption>
    </figure>
  );
}

/** The receipt line and the two pages side by side. One column on a phone. */
export function EvidencePair({ badge, receipt, crops }: { badge: string; receipt: string; crops: readonly Crop[] }) {
  return (
    <div className={s.wrap}>
      <p className={s.receipt}><span className={s.badge}>{badge}</span><span>{receipt}</span></p>
      <div className={s.pair}>
        {crops.map((crop) => <Panel key={crop.file} crop={crop} />)}
      </div>
    </div>
  );
}

/** A fixed block of named lines: what was run, what was not, on which file, with what standing. */
export function StatusBlock({ lines }: { lines: readonly (readonly [string, string])[] }) {
  return (
    <dl className={s.status}>
      {lines.map(([term, value]) => (
        <div key={term} className={s.line}>
          <dt className={s.term}>{term}</dt>
          <dd className={s.value}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function NextLinks({ label, links }: { label: string; links: readonly { href: string; label: string }[] }) {
  return (
    <nav aria-label={label}>
      <ul className={s.links}>
        {links.map((link) => (
          <li key={link.href}><Link className={s.link} href={link.href as Route} prefetch={false}>{link.label}</Link></li>
        ))}
      </ul>
    </nav>
  );
}
