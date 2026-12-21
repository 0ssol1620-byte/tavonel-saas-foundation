import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { revisionOfChange } from "@/lib/v34/evidence-status";
import { signedProductDemo, SIGNED_PRODUCT_DEMO_IDS, type SignedProductDemo } from "@/lib/signed-product-demo";
import s from "./compile-band.module.css";

/*
  The compile band: the stages of one compile, as a table, read from the public sample's own run. Server
  component with no client script. It draws no image, svg or canvas: the table is the visual.

  What it is. The sample is the repository's synthetic FP-200 documents, compiled through the same candidate,
  review, activation, grounded-answer and signed-export contracts as the product (lib/signed-product-demo.ts).
  Every figure and word in a row is a field of that run, formatted here; this file types no number, no hash and
  no date. The provenance line under the table is computed by ProofSurface (lib/v34/route-provenance.ts) from
  the sample World's id and the compile's manifest digest.

  Rules it keeps:
    - A synthetic-sample ProofSurface, so the in-frame label travels with any crop of the table, and the
      surface carries no `verification`: a passed check in a row is a check the run recorded, not a claim that
      the sample is verified.
    - Change and checks are separate facts. "value: changed" says the sample's before/after values differ;
      "passed" says a check the run recorded. Neither is derived from the other.
    - Fail closed: a run whose candidate, validation or answer is not in the state a row names (or whose
      manifest digest is not a sha256) makes `compileBandView` throw. Review and activation rows print the
      status the data carries, whatever it is, and never claim more.
*/

const bare = (digest: string) => digest.replace(/^sha256:/, "");
const short = (digest: string) => bare(digest).slice(0, 8);
const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;
const outcome = (ok: boolean) => (ok ? "passed" : "failed");

export type CompileBandRow = Readonly<{
  key: string;
  stage: string;
  /** What the stage produced. */
  produced: string;
  /** What the run recorded about it. */
  recorded: string;
}>;

export type CompileBandView = Readonly<{
  title: string;
  world: string;
  /** The compile's manifest digest as 64 bare hex, the digest the surface carries. */
  digest: string;
  rows: readonly CompileBandRow[];
}>;

const CHECK_LABEL = {
  deterministicMaterialization: "deterministic output",
  sourceCoverage: "source coverage",
  evidenceCoverage: "evidence coverage",
  immutableInputsOnly: "immutable inputs",
} as const satisfies Record<keyof SignedProductDemo["candidate"]["validationChecks"], string>;

/**
 * The stages of the sample's compile, answer-first: the grounded answer leads the table, then the trace
 * rows (sources, compile, validate, review, activate, export) follow below it. Throws if the run is not in
 * the state a row names.
 */
export function compileBandView(demo: SignedProductDemo = signedProductDemo): CompileBandView {
  const { candidate, fixture, change, review, activation, answer, signedExport } = demo;
  if (candidate.lifecycle !== "candidate") throw new Error(`compile_band_run_is_not_a_candidate: ${candidate.lifecycle}`);
  if (candidate.validationStatus !== "passed") throw new Error(`compile_band_validation_not_passed: ${candidate.validationStatus}`);
  if (answer.status !== "grounded") throw new Error(`compile_band_answer_not_grounded: ${answer.status}`);
  const digest = bare(candidate.manifestDigest);
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("compile_band_manifest_digest_invalid");
  const pages = fixture.sources.reduce((sum, source) => sum + source.pageCount, 0);
  const checks = Object.entries(candidate.validationChecks) as [keyof typeof CHECK_LABEL, boolean][];
  const { counts } = candidate;
  // widened from the data's literals: a sample whose two values match is a runtime case the compiler cannot rule out
  const [from, to]: [string, string] = [change.from, change.to];
  const valueChange = revisionOfChange({ from, to });
  return {
    title: fixture.title,
    world: SIGNED_PRODUCT_DEMO_IDS.worldStateId,
    digest,
    rows: [
      {
        key: "answer",
        stage: "Answer",
        produced: answer.question,
        recorded: `${answer.status} · cites page ${count(answer.citation.pageNumber1)} · ${answer.citation.evidenceId}`,
      },
      {
        key: "sources",
        stage: "Sources",
        produced: `${plural(fixture.sources.length, "document", "documents")} · ${plural(pages, "page", "pages")}`,
        recorded: `value: ${valueChange} · ${change.from} to ${change.to}`,
      },
      {
        key: "compile",
        stage: "Compile",
        produced: `${plural(counts.topics, "topic", "topics")} · ${plural(counts.entities, "entity", "entities")} · ${plural(counts.claims, "claim", "claims")} · ${plural(counts.evidence, "evidence record", "evidence records")} · ${plural(counts.relations, "relation", "relations")}`,
        recorded: `lifecycle: ${candidate.lifecycle} · manifest ${short(candidate.manifestDigest)}`,
      },
      {
        key: "validate",
        stage: "Validate",
        produced: plural(checks.length, "check", "checks"),
        recorded: checks.map(([id, ok]) => `${CHECK_LABEL[id]} ${outcome(ok)}`).join(" · "),
      },
      {
        key: "review",
        stage: "Review",
        produced: `decision by ${review.actor}`,
        recorded: `${review.decision} · ${review.recordedAt.slice(0, 10)}`,
      },
      {
        key: "activate",
        stage: "Activate",
        produced: `revision ${count(activation.revision)} of the sample World`,
        recorded: `status: ${activation.status} · manifest ${short(activation.manifestDigest)}`,
      },
      {
        key: "export",
        stage: "Export",
        produced: `${plural(signedExport.fileCount, "file", "files")} in a signed manifest`,
        recorded: `signature check: ${outcome(signedExport.verified)} · public sample key`,
      },
    ],
  };
}

/** `centered` puts a band that sits under a centred hero on the centre line; in a hero's art column it fills the column. */
export function CompileBand({ centered = false }: { centered?: boolean }) {
  const view = compileBandView();
  return (
    <div className={centered ? `${s.band} ${s.centered}` : s.band} data-compile-band="">
      <ProofSurface
        assetClass="synthetic-sample"
        source={{ world: view.world, digest: view.digest, origin: "public-source" }}
        caption={`Sample: the answer-first compile path of "${view.title}", the grounded answer first and then one row per stage, each read from that run.`}
      >
        <div className={s.stage}>
          <table className={s.table}>
            <caption className={s.title}>{view.title}</caption>
            <tbody className={s.body}>
              {view.rows.map((row) => (
                <tr key={row.key} className={s.row} data-compile-stage={row.key}>
                  <th scope="row" className={s.stageCell}>
                    <span className={s.name}>{row.stage}</span>
                  </th>
                  <td className={s.cell}>
                    <span className={s.produced} data-derived="1">{row.produced}</span>
                    <span className={s.recorded} data-derived="1">{row.recorded}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ProofSurface>
    </div>
  );
}
