import {
  TRUST_PROVISIONS,
  TRUST_PROVISION_STATES,
  TRUST_PROVISION_STATE_LABEL,
  trustProvisionCounts,
} from "@/content/trust/provisions";
import { BOUNDARY, DIAGRAM } from "./security-content";
import s from "./security.module.css";

/*
  The drawings of /security, in plain boxes so their words keep their size on a phone. A solid
  border is a stage, a dashed one is a candidate, the diamond is the person who approves. Mint marks
  that gate and the active World behind it, and nothing else.
*/

/** The four stages inside the workspace boundary, then the gate, then the active World. */
export function BoundaryMap() {
  return (
    <figure className={s.map}>
      <div className={s.mapRow}>
        <div className={s.zone}>
          <p className={s.zoneName}>{DIAGRAM.boundary}</p>
          <ol className={s.stages}>
            {BOUNDARY.steps.map(([name], index) => (
              <li key={name} className={`${s.stage} ${index === BOUNDARY.steps.length - 1 ? s.candidate : s.node}`}>{name}</li>
            ))}
          </ol>
        </div>
        <p className={s.gate}><span className={s.diamond} aria-hidden="true" />{DIAGRAM.gate}</p>
        <p className={s.active}>{DIAGRAM.active}</p>
      </div>
      <figcaption className={s.mapNote}>{DIAGRAM.refused}</figcaption>
    </figure>
  );
}

/** Two inputs on separate paths into the verifier: the fingerprint does not come out of the archive. */
export function VerifyMap() {
  return (
    <div className={s.verifyMap}>
      <ul className={s.inputs}>
        <li className={s.node}>{DIAGRAM.archive}</li>
        <li className={s.node}>{DIAGRAM.fingerprint}</li>
      </ul>
      <p className={s.joint}><span className={s.srOnly}>go into </span><span aria-hidden="true">→</span></p>
      <p className={s.node}>{DIAGRAM.verifier}</p>
      <p className={s.joint}><span className={s.srOnly}>which reports </span><span aria-hidden="true">→</span></p>
      <p className={s.node}>{DIAGRAM.verdict}</p>
    </div>
  );
}

/** One bar per state, sized from the same counts as the rows below. The word and the number carry it. */
export function ProvisionBars() {
  const counts = trustProvisionCounts();
  return (
    <ul className={s.bars}>
      {TRUST_PROVISION_STATES.map((state) => (
        <li key={state} className={s.bar} data-state={state}>
          <span>{TRUST_PROVISION_STATE_LABEL[state]}</span>
          <span className={s.barCount}>{counts[state]}</span>
          <span className={s.track} aria-hidden="true">
            <span className={s.fill} style={{ width: `${(counts[state] / TRUST_PROVISIONS.length) * 100}%` }} />
          </span>
        </li>
      ))}
    </ul>
  );
}
