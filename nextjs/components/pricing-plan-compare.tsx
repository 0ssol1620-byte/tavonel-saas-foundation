import styles from "./pricing-plan-compare.module.css";

export type PlanCompareRow = Readonly<{
  /** Display name, as the plan card prints it. */
  name: string;
  /** Monthly price in whole USD, from the billing catalog. */
  priceUsd: number;
  /** Included knowledge queries each month; null where the plan carries no monthly allowance (the free trial). */
  kqu: number | null;
}>;

const grouped = (value: number) => value.toLocaleString("en-US");
const share = (value: number, max: number) => max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;

/** The $-and-KQU difference between two plans, derived from the rows rather than typed. */
export function planUpgradeDelta(from: PlanCompareRow, to: PlanCompareRow) {
  if (from.kqu === null || to.kqu === null) return null;
  return { extraUsd: to.priceUsd - from.priceUsd, extraKqu: to.kqu - from.kqu, multiple: from.kqu > 0 ? to.kqu / from.kqu : null };
}

/**
 * Presentation over catalog values: a price and a KQU bar per plan, and the Personal to Developer step zoomed
 * on its own scale. It owns no pricing values; every figure arrives in `rows`.
 */
export default function PricingPlanCompare({ rows, fromName = "Personal", toName = "Developer" }: {
  rows: readonly PlanCompareRow[];
  fromName?: string;
  toName?: string;
}) {
  const maxKqu = Math.max(0, ...rows.map(row => row.kqu ?? 0));
  const from = rows.find(row => row.name === fromName);
  const to = rows.find(row => row.name === toName);
  const delta = from && to ? planUpgradeDelta(from, to) : null;
  const zoomMax = from && to ? Math.max(from.kqu ?? 0, to.kqu ?? 0) : 0;

  return <section className={styles.compare} aria-labelledby="pricing-compare-title">
    <div className={styles.head}>
      <h3 id="pricing-compare-title">Monthly price and knowledge queries, side by side</h3>
      <p className={styles.note}>
        <strong>PCU</strong> = one standard page you compile. <strong>KQU</strong> = one answered Ask or search request.
        Plans include a monthly amount of each.
      </p>
    </div>
    <div className={styles.body}>
      <ul className={styles.rows} aria-label="Monthly price and included KQU by plan">
        {rows.map(row => <li key={row.name} className={styles.row} data-highlight={row.name === fromName || row.name === toName ? 1 : 0}>
          <span className={styles.name}>{row.name}</span>
          <span className={styles.price}>${grouped(row.priceUsd)}<small>/mo</small></span>
          <span className={styles.track} aria-hidden="true">
            {row.kqu !== null ? <span className={styles.bar} style={{ width: `${Math.max(share(row.kqu, maxKqu), 1.5)}%` }} /> : null}
          </span>
          <span className={styles.value}>{row.kqu !== null ? `${grouped(row.kqu)} KQU` : "Trial allowance"}</span>
        </li>)}
      </ul>
      {from && to && delta ? <div className={styles.upgrade} role="group" aria-label={`${fromName} versus ${toName}`}>
        <p className={styles.upgradeTitle}>
          <span className={styles.badge}>+${grouped(delta.extraUsd)}/mo</span>
          <span>{fromName} → {toName}: <strong>+{grouped(delta.extraKqu)} KQU</strong>{delta.multiple ? ` (${Number.isInteger(delta.multiple) ? delta.multiple : delta.multiple.toFixed(1)}× the queries)` : ""}</span>
        </p>
        {[from, to].map(row => <div key={row.name} className={styles.pair}>
          <span className={styles.pairName}>{row.name}</span>
          <span className={styles.pairTrack} aria-hidden="true">
            <span className={styles.pairBar} data-plan={row.name === toName ? "to" : "from"} style={{ width: `${Math.max(share(row.kqu ?? 0, zoomMax), 1.5)}%` }} />
          </span>
          <span className={styles.pairValue}>{grouped(row.kqu ?? 0)} KQU · ${grouped(row.priceUsd)}</span>
        </div>)}
      </div> : null}
    </div>
  </section>;
}
