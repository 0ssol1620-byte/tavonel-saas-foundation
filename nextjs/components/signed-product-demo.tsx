import DemoVersionDiff from "./demo-version-diff";
import { SampleFrame } from "./v34/routes/enterprise/sample-frame";
import { ButtonLink } from "./v34/ui/button-link";
import { createWorldAction } from "./v34/ui/create-world";
import { DEMO_SOURCE_PAGE } from "@/lib/demo-source-page";
import type { SignedProductDemo } from "@/lib/signed-product-demo";
import styles from "./signed-product-demo.module.css";

const shortDigest = (value: string) => `${value.slice(0, 19)}…${value.slice(-10)}`;

/** The six steps in page order. `mark` is the state the step leaves behind, drawn on its node. */
const RAIL = [
  { id: "step-source", label: "Source" },
  { id: "step-change", label: "Change" },
  { id: "step-candidate", label: "Candidate", mark: "candidate", gate: "Review" },
  { id: "step-active", label: "Active", mark: "active" },
  { id: "step-answer", label: "Answer ↔ Evidence" },
  { id: "step-export", label: "Signed export" },
] as const;

export default function SignedProductDemo({ demo }: { demo: SignedProductDemo }) {
  const checks = Object.entries(demo.candidate.validationChecks);
  const action = createWorldAction();
  return (
    <article className={styles.demo} aria-labelledby="signed-demo-title">
      <header className={styles.hero}>
        <p className={styles.disclosure}>{demo.disclosure}</p>
        <div className={styles.heroGrid}>
          <div>
            <p className={styles.eyebrow}>One source revision · one inspectable path</p>
            <h1 id="signed-demo-title">Follow one change all the way out.</h1>
            <div className={styles.actions}>
              <ButtonLink href={action.href} tone="onDark">{action.label}</ButtonLink>
              <a href="#demo-steps">See the six steps</a>
            </div>
          </div>
          <p className={styles.lede}>
            Open the synthetic source, inspect the candidate and review event, then follow the
            activated sample World into a grounded answer and a cryptographically verified export.
          </p>
        </div>
        <p className={styles.boundary}>
          This page executes repository contracts at build time. Its activation event is a fixed
          sample record, never a production database mutation. Its public fixture key proves only
          that the displayed manifest bytes have not changed.
        </p>
      </header>

      <nav id="demo-steps" className={styles.rail} aria-label="Steps on this page">
        <ol>
          {RAIL.map((item, index) => (
            <li key={item.id}>
              <a href={`#${item.id}`} data-mark={"mark" in item ? item.mark : undefined}>
                <span aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                {item.label}
              </a>
              {"gate" in item ? <span className={styles.railGate}><i aria-hidden="true" />{item.gate}</span> : null}
            </li>
          ))}
        </ol>
      </nav>

      <ol id="walkthrough" className={styles.story} aria-label="Source to signed export">
        <li id="step-source" className={styles.step}>
          <div className={styles.stepHeading}>
            <span aria-hidden="true">01</span>
            <div><p>Source</p><h2>Four files, with their bytes named.</h2></div>
          </div>
          <ul className={styles.sources} aria-label="Synthetic source files">
            {demo.fixture.sources.map((source) => (
              <li key={source.documentId}>
                <a href={source.href} target="_blank" rel="noreferrer">{source.label}</a>
                <small>{source.pageCount} page · <code>{shortDigest(source.sha256)}</code></small>
              </li>
            ))}
          </ul>
        </li>

        <li id="step-change" className={styles.step}>
          <div className={styles.stepHeading}>
            <span aria-hidden="true">02</span>
            <div><p>Change</p><h2>The interval moved; the old value stays visible.</h2></div>
          </div>
          <div className={styles.change} aria-label="Detected source change">
            <div><span>Revision B</span><del>{demo.change.from}</del></div>
            <span className={styles.arrow} aria-hidden="true">→</span>
            <div><span>Revision C</span><ins>{demo.change.to}</ins></div>
          </div>
          <p className={styles.meta}>Bound to source version <code>{demo.change.sourceVersionId}</code>.</p>
          {/*
            Gap #12. The step stated the change and stopped there, so whether the compile noticed
            was something a reader had to take on trust. `DemoVersionDiff` compiles the corpus
            either side of the change notice and reports the difference between the two finished
            artifacts -- including the claim that revision B is superseded, in the compiler's own
            words rather than in ours.
          */}
          <DemoVersionDiff />
        </li>

        <li id="step-candidate" className={styles.step}>
          <div className={styles.stepHeading}>
            <span aria-hidden="true">03</span>
            <div><p>Compile and review</p><h2>A candidate first. A durable decision second.</h2></div>
          </div>
          <div className={`${styles.facing} ${styles.gated}`}>
            <section aria-labelledby="candidate-heading">
              <p className={styles.state}>CANDIDATE · VALIDATION {demo.candidate.validationStatus.toUpperCase()}</p>
              <h3 id="candidate-heading">Compiled output</h3>
              <dl>
                <div><dt>Collection</dt><dd><code>{demo.candidate.collectionId}</code></dd></div>
                <div><dt>Manifest</dt><dd><code>{shortDigest(demo.candidate.manifestDigest)}</code></dd></div>
                <div><dt>Promotion</dt><dd><code>candidatePromotion=false</code></dd></div>
              </dl>
              <ul className={styles.checks} aria-label="Candidate validation checks">
                {checks.map(([label, passed]) => <li key={label}>{passed ? "Passed" : "Failed"} · {label}</li>)}
              </ul>
            </section>
            <p className={styles.gate}><i aria-hidden="true" />Person approves</p>
            <section aria-labelledby="review-heading">
              <p className={styles.state}>REVIEW · {demo.review.decision.toUpperCase()}</p>
              <h3 id="review-heading">Human decision record</h3>
              <blockquote>{demo.review.reason}</blockquote>
              <dl>
                <div><dt>Event</dt><dd><code>{demo.review.eventId}</code></dd></div>
                <div><dt>Evidence</dt><dd><code>{demo.review.evidenceId}</code></dd></div>
                <div><dt>Recorded</dt><dd>{demo.review.recordedAt}</dd></div>
              </dl>
            </section>
          </div>
        </li>

        <li id="step-active" className={styles.step}>
          <div className={styles.stepHeading}>
            <span aria-hidden="true">04</span>
            <div><p>Activation</p><h2>The pointer moves only after review.</h2></div>
          </div>
          <div className={styles.activation}>
            <p><span className={styles.activeDot} aria-hidden="true" />{demo.activation.status} · revision {demo.activation.revision}</p>
            <code>{demo.activation.worldStateId}</code>
            <small>Atomic sample transition · manifest {shortDigest(demo.activation.manifestDigest)}</small>
          </div>
        </li>

        <li id="step-answer" className={styles.step}>
          <div className={styles.stepHeading}>
            <span aria-hidden="true">05</span>
            <div><p>Answer and evidence</p><h2>The answer keeps a way home.</h2></div>
          </div>
          <div className={`${styles.facing} ${styles.stacked}`}>
            <section aria-labelledby="answer-heading">
              <p className={styles.state}>GROUNDED ANSWER</p>
              <h3 id="answer-heading">{demo.answer.question}</h3>
              <p className={styles.answer}>{demo.answer.text}</p>
              <small>Receipt <code>{shortDigest(demo.answer.receipt.outputSha256)}</code></small>
            </section>
            <section className={styles.evidence} aria-labelledby="evidence-heading">
              <p className={styles.state}>EXACT SOURCE REGION</p>
              <h3 id="evidence-heading">Page {demo.answer.citation.pageNumber1}</h3>
              <div className={styles.frameHost}>
                <SampleFrame
                  demo={demo}
                  pageText={DEMO_SOURCE_PAGE}
                  caption={`Page ${demo.answer.citation.pageNumber1} · bbox [${demo.answer.citation.bbox1000?.join(", ")}]`}
                />
              </div>
              <a href={demo.answer.sourceHref} target="_blank" rel="noreferrer">Open the source page</a>
            </section>
          </div>
        </li>

        <li id="step-export" className={styles.step}>
          <div className={styles.stepHeading}>
            <span aria-hidden="true">06</span>
            <div><p>Signed export</p><h2>Integrity is verifiable away from TAVONEL.</h2></div>
          </div>
          <div className={styles.exportRecord}>
            <p className={styles.verified}><span aria-hidden="true">✓</span> Ed25519 signature verified against this sample manifest</p>
            <dl>
              <div><dt>Manifest schema</dt><dd>{demo.signedExport.schemaVersion}</dd></div>
              <div><dt>Package files</dt><dd>{demo.signedExport.fileCount}</dd></div>
              <div><dt>Lifecycle</dt><dd>{demo.signedExport.lifecycle}</dd></div>
              <div><dt>Promotion claim</dt><dd><code>candidatePromotion=false</code></dd></div>
              <div><dt>Key</dt><dd><code>{demo.signedExport.signature.keyId}</code></dd></div>
              <div><dt>Signed payload</dt><dd><code>{shortDigest(demo.signedExport.signature.signedPayloadSha256)}</code></dd></div>
            </dl>
            <p className={styles.boundary}>
              A valid signature proves manifest integrity. It does not certify semantic quality,
              customer approval, or current activation status.
            </p>
            <a href={demo.signedExport.verifierHref} download>Download the offline verifier</a>
          </div>
        </li>
      </ol>
    </article>
  );
}
