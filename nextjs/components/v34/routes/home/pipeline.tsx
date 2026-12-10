"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ButtonLink } from "@/components/v34/ui/button-link";
import type { PipelineCta, PipelineStep } from "@/lib/v34/pipeline";
import s from "./pipeline.module.css";

/**
 * The four-step pipeline as an accessible tabs pattern, then the way on. The server renders every
 * panel; the step rail and the hiding of inactive panels arrive only after hydration, so without
 * JavaScript the four steps read as stacked panels. No autoplay and no timers.
 *
 * The words and the destinations arrive as props from the server (`home.tsx`), so this client module
 * imports only the types and never the route registry.
 */
export function Pipeline({ steps, label, cta }: {
  steps: readonly PipelineStep[];
  label: string;
  cta: PipelineCta;
}) {
  const count = steps.length;
  const id = useId();
  const [active, setActive] = useState(0);
  const [ready, setReady] = useState(false);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => setReady(true), []);

  const go = (index: number, focus = false) => {
    const next = (index + count) % count;
    setActive(next);
    if (focus) tabs.current[next]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const target =
      event.key === "ArrowRight" || event.key === "ArrowDown" ? active + 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? active - 1
      : event.key === "Home" ? 0
      : event.key === "End" ? count - 1
      : null;
    if (target === null) return;
    event.preventDefault();
    go(target, true);
  };

  return (
    <div className={s.root} data-ready={ready ? "" : undefined} data-pipeline="">
      <div role="tablist" aria-label={label} className={s.tablist}>
        {steps.map((step, i) => (
          <button
            key={step.id}
            ref={(el) => { tabs.current[i] = el; }}
            id={`${id}-tab-${i}`}
            type="button"
            role="tab"
            aria-selected={i === active}
            aria-controls={`${id}-panel-${i}`}
            tabIndex={i === active ? 0 : -1}
            className={s.tab}
            data-step={step.id}
            onClick={() => go(i)}
            onKeyDown={onKeyDown}
          >
            <small className={s.tabNo}>{step.ordinal}</small>
            {step.label}
          </button>
        ))}
      </div>
      {steps.map((step, i) => (
        <section
          key={step.id}
          id={`${id}-panel-${i}`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-${i}`}
          hidden={ready && i !== active}
          className={i === 0 ? s.panel : `${s.panel} ${s.panelFollowing}`}
        >
          <p className={s.eyebrow}>{step.ordinal} / {step.label}</p>
          <h3 className={s.heading}>{step.heading}</h3>
          <div className={s.copy}>
            <p className={s.body}>{step.body}</p>
            <p className={s.proof}><span className={s.proofLabel}>Check it</span>{step.proof}</p>
          </div>
        </section>
      ))}
      <div className={s.actions}>
        <ButtonLink href={cta.primary.href} tone="primary" analytics={cta.primary.analytics}>{cta.primary.label}</ButtonLink>
        <ButtonLink href={cta.secondary.href} tone="secondary" analytics={cta.secondary.analytics}>{cta.secondary.label}</ButtonLink>
        <Link className={s.textLink} href={cta.tertiary.href} prefetch={false} data-analytics={cta.tertiary.analytics}>{cta.tertiary.label}</Link>
      </div>
    </div>
  );
}
