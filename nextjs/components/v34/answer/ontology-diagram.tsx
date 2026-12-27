import { Section } from "@/components/v34/ui/section";
import s from "./ontology-diagram.module.css";

/**
 * Three tiers, top to bottom, so it fits a phone without scrolling: the source, the things read from it, and the typed
 * relations with where each one ends. Abstain is not a relation, so it hangs off no record.
 */
export default function OntologyDiagram() {
  return (
    <Section surface="deep" title="A typed ontology in three tiers" lead="A simplified picture: the live engine's claim path, not every kind or link.">
      <svg className={s.svg} viewBox="0 0 360 466" role="img" aria-labelledby="onto-title onto-desc">
        <title id="onto-title">Typed ontology: Document, then Claim and Entity, then typed relations</title>
        <desc id="onto-desc">A document version yields claims and entities. A claim mentions an entity, is supported_by a page region, and may contradict another claim, which is flagged for a person. A question that matches nothing is declined.</desc>
        <text className={s.tier} x="8" y="16">1 · SOURCE</text>
        <rect className={s.box} x="60" y="26" width="240" height="56" rx="10" />
        <text className={s.name} x="180" y="50" textAnchor="middle">Document</text>
        <text className={s.sub} x="180" y="69" textAnchor="middle">one version of a file</text>
        <path className={s.line} d="M120 82 V136 M240 82 V136" />
        <path className={s.head} d="M115 130 h10 l-5 8 z M235 130 h10 l-5 8 z" />
        <text className={s.tier} x="8" y="124">2 · THINGS</text>
        <rect className={s.box} x="8" y="138" width="148" height="56" rx="10" />
        <text className={s.name} x="82" y="162" textAnchor="middle">Claim</text>
        <text className={s.sub} x="82" y="181" textAnchor="middle">a statement in it</text>
        <rect className={s.box} x="204" y="138" width="148" height="56" rx="10" />
        <text className={s.name} x="278" y="162" textAnchor="middle">Entity</text>
        <text className={s.sub} x="278" y="181" textAnchor="middle">a named thing</text>
        <path className={s.line} d="M156 166 H196" />
        <path className={s.head} d="M196 161 v10 l8 -5 z" />
        <text className={s.rel} x="180" y="212" textAnchor="middle">mentions</text>
        <text className={s.tier} x="36" y="234">3 · TYPED RELATIONS AND OUTCOMES</text>
        <path className={s.line} d="M24 194 V352 M24 274 H116 M24 352 H116" />
        <path className={s.head} d="M116 269 v10 l8 -5 z M116 347 v10 l8 -5 z" />
        <text className={s.rel} x="30" y="264">supported_by</text>
        <text className={s.rel} x="30" y="342">contradicts</text>
        <rect className={s.page} x="124" y="246" width="228" height="56" rx="10" />
        <text className={s.name} x="238" y="270" textAnchor="middle">Page</text>
        <text className={s.sub} x="238" y="289" textAnchor="middle">region on that version</text>
        <rect className={s.conflict} x="124" y="324" width="228" height="56" rx="10" />
        <text className={s.name} x="238" y="348" textAnchor="middle">Conflict</text>
        <text className={s.sub} x="238" y="367" textAnchor="middle">flagged for a person</text>
        <path className={s.dashed} d="M8 430 H116" />
        <path className={s.head} d="M116 425 v10 l8 -5 z" />
        <text className={s.rel} x="8" y="420">no match</text>
        <rect className={s.abstain} x="124" y="402" width="228" height="56" rx="10" />
        <text className={s.name} x="238" y="426" textAnchor="middle">Abstain</text>
        <text className={s.sub} x="238" y="445" textAnchor="middle">the question is declined</text>
      </svg>
    </Section>
  );
}
