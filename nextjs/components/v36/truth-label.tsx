import { V36_TRUTH_STATES, type V36TruthState } from "@/lib/v36/route-map";
import s from "./truth-label.module.css";

/** What each state asserts. A label says no more than its receipt, and "UNKNOWN" is not a pass. */
export const TRUTH_COPY: Record<V36TruthState | "UNKNOWN", { label: string; meaning: string }> = {
  DESIGN: { label: "Design", meaning: "Specified target; no code behind it." },
  CODE: { label: "Code", meaning: "Implemented in the repository; not shown to run." },
  TESTED: { label: "Tested", meaning: "A reproducible test receipt exists." },
  DEPLOYED: { label: "Deployed", meaning: "Verified in a named environment with its flags." },
  CUSTOMER_VERIFIED: { label: "Customer verified", meaning: "Accepted by an actual external customer." },
  UNKNOWN: { label: "Unknown", meaning: "No evidence was read. This is not a pass." },
};

/** The state, as words plus a glyph that fills in as evidence strengthens. */
export function TruthLabel({ state }: { state: V36TruthState | "UNKNOWN" }) {
  const { label, meaning } = TRUTH_COPY[state];
  const filled = state !== "UNKNOWN" && V36_TRUTH_STATES.indexOf(state) >= V36_TRUTH_STATES.indexOf("TESTED");
  return (
    <span className={`${s.label} ${filled ? s.filled : ""}`} title={meaning}>
      <span className={s.glyph} aria-hidden="true" />
      <span>{label}</span>
      <span className="sr-only">. {meaning}</span>
    </span>
  );
}
