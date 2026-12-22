import type { ReactNode } from "react";
import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { readPublicCorpus } from "@/lib/v34/public-corpus";
import { readClaimTrace, type ClaimTraceRow } from "@/lib/v34/domain-proofs";
import { PUBLIC_WORLD_SOURCE } from "@/lib/v34/route-provenance";
import s from "./domain-proof.module.css";

/*
  /research's opening proof: a claim -> evidence -> limitation trace across more than one source, the way
  a reader checks a finding (what is claimed, which sources and records carry it, what it does not show),
  not a page of a filing. Every sentence is a record's own note or a count taken from the corpus' edges;
  the words between them are the only typed text. A ProofSurface of class compiled-proof, digest = the corpus' own.

  What it is not: it is not a literature review and not a finding of its own. The caption says so.
  Status is a word, never a colour alone. No image of its own; no animation.
*/

const status = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

function Step({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className={s.step}>
      <p className={s.stepName}>{name}</p>
      {children}
    </div>
  );
}

function Trace({ row }: { row: ClaimTraceRow }) {
  const linked = row.records.count > 0;
  return (
    <li className={s.trace} data-claim={row.id}>
      <Step name="Claim">
        <p className={s.claimLabel}>{row.claimLabel}</p>
        <p className={s.claim}>{row.claim}</p>
      </Step>
      <Step name="Evidence">
        <ul className={s.sourceList}>
          {row.sources.map((src) => (
            <li key={src.id} className={s.source}>
              <a className={s.cite} href={src.href} target="_blank" rel="noopener noreferrer">
                {src.label}
                <span className={s.visuallyHidden}> (opens in a new tab)</span>
              </a>
              <span className={s.sourceKind}>{src.kind} · {src.relation}</span>
            </li>
          ))}
        </ul>
        <p className={s.records}>
          {linked ? `${row.records.count} ${row.records.noun}` : `No ${row.records.noun.replace(/^relations/, "relation")}`}
        </p>
      </Step>
      <Step name="Limitation">
        <p className={s.limitation}>{row.limitation}</p>
        <p className={s.statusLine}>Record status: <b className={s.status}>{status(row.limitationStatus)}</b></p>
      </Step>
    </li>
  );
}

export function ClaimTrace() {
  const trace = readClaimTrace(readPublicCorpus());
  const caption = `A claim trace compiled from the public reference corpus. It shows how a claim keeps the sources it came from and the limit of what it shows, across ${trace.sourceCount} public sources. It is not a finding of its own.`;
  return (
    <div className={s.band} data-claim-trace="">
      <ProofSurface assetClass="compiled-proof" source={PUBLIC_WORLD_SOURCE} caption={caption}>
        <div className={s.card}>
          <header className={s.head}>
            <p className={s.kicker}>Claim trace</p>
            <p className={s.title}>Claim, evidence, limitation</p>
          </header>
          <ol className={s.traces}>{trace.rows.map((row) => <Trace key={row.id} row={row} />)}</ol>
        </div>
      </ProofSurface>
    </div>
  );
}
