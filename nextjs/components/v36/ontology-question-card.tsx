import { TruthLabel } from "@/components/v36/truth-label";
import { ONTOLOGY_QUESTION_CONTRACT } from "@/lib/v36/world-gaps";
import s from "./ontology-question-card.module.css";

/** Preview of the ontology clarifying question. A route records questions and answers, but this card still has no handler: it never calls anything. */
export function OntologyQuestionCard() {
  return (
    <section className={s.card} aria-labelledby="ontology-question-title" data-testid="ontology-question-card">
      <h3 id="ontology-question-title">Questions about this ontology <TruthLabel state="CODE" /></h3>
      <p>{ONTOLOGY_QUESTION_CONTRACT.reason}</p>
      <p className={s.sample}>Sample shape: &ldquo;Is a Supplier the same class as a Vendor?&rdquo; Answers would record who answered and when.</p>
      <div className={s.actions}>
        <button type="button" disabled>Accept</button>
        <button type="button" disabled>Defer</button>
      </div>
    </section>
  );
}
