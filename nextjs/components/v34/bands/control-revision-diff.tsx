import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { readPublicCorpus } from "@/lib/v34/public-corpus";
import { readControlRevision, type RevisionMark, type RevisionRow } from "@/lib/v34/domain-proofs";
import { PUBLIC_WORLD_SOURCE } from "@/lib/v34/route-provenance";
import s from "./domain-proof.module.css";

/*
  /engineering's opening proof: a control revision diff, the way a standards reader meets a revision
  (what was added, what was revised, what stayed), not a page of a filing. Every row is a record of the
  public reference corpus' NIST SP 800-53 release: its label, its own sentence, and the publication that
  documents it. A ProofSurface of class compiled-proof, digest = the corpus' own.

  What it is not: it is not a statement that any system implements a control. The caption says so.
  The mark is a glyph and a word, never a colour alone. No image of its own; no animation.
*/

const MARK: Record<RevisionMark, { glyph: string; word: string }> = {
  added: { glyph: "+", word: "Added" },
  revised: { glyph: "~", word: "Revised" },
  unchanged: { glyph: "=", word: "Unchanged" },
};

function Row({ row }: { row: RevisionRow }) {
  const mark = MARK[row.mark];
  return (
    <li className={s.row} data-mark={row.mark}>
      <span className={s.mark}>
        <span className={s.glyph} aria-hidden="true">{mark.glyph}</span>
        <span className={s.word}>{mark.word}</span>
      </span>
      <span className={s.record}>{row.label}</span>
      <span className={s.said}>{row.note}</span>
      <a className={s.cite} href={row.source.href} target="_blank" rel="noopener noreferrer">
        {row.source.label} {row.source.version}
        <span className={s.visuallyHidden}> (opens in a new tab)</span>
      </a>
    </li>
  );
}

export function ControlRevisionDiff() {
  const revision = readControlRevision(readPublicCorpus());
  const { release } = revision;
  const caption = `A revision diff compiled from the public reference corpus' record of ${release.label}. It shows how a change keeps its record and its source. A listed change is what NIST published; it is not evidence that any system implements it.`;
  return (
    <div className={s.band} data-control-revision="">
      <ProofSurface assetClass="compiled-proof" source={PUBLIC_WORLD_SOURCE} caption={caption}>
        <div className={s.card}>
          <header className={s.head}>
            <p className={s.kicker}>Revision diff</p>
            <p className={s.title}>{release.label}</p>
            <p className={s.meta}>
              Published {release.date} ·{" "}
              <a className={s.cite} href={release.href} target="_blank" rel="noopener noreferrer">
                {release.sourceLabel}
                <span className={s.visuallyHidden}> (opens in a new tab)</span>
              </a>
            </p>
            <p className={s.meta}>{release.note}</p>
          </header>
          <p className={s.group}>Controls and enhancements</p>
          <ul className={s.rows}>{revision.controls.map((row) => <Row key={row.id} row={row} />)}</ul>
          <p className={s.group}>Also addressed by the release</p>
          <ul className={s.rows}>{revision.related.map((row) => <Row key={row.id} row={row} />)}</ul>
        </div>
      </ProofSurface>
    </div>
  );
}
