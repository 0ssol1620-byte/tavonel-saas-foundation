import { WorldThumb } from "@/components/v34/bands/world-thumb";
import Link from "next/link";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import V34Page from "@/components/v34/shell/v34-page";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { CorpusStats } from "@/components/v34/ui/corpus-stats";
import { createWorldAction } from "@/components/v34/ui/create-world";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { RecordCard } from "@/components/v34/ui/record-card";
import { Section } from "@/components/v34/ui/section";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "@/lib/v34/public-corpus";
import { v34Route } from "@/lib/v34/routes";
import { FINAL, NEXT, SAMPLE, STEPS } from "./studio-content";
import s from "./studio.module.css";


/** "01", "02", ... counted from the list position. */
const ordinal = (index: number) => String(index + 1).padStart(2, "0");

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function StudioBody() {
  const record = v34Route("studio");
  const stats = PUBLIC_CORPUS_STATS(readPublicCorpus());
  const action = createWorldAction();
  return (
    <>
      <Hero
        variant="split"
        surface="deep"
        eyebrow={record.ogLabel}
        title={record.heading}
        lead={record.description}
        actions={<ButtonLink href={action.href} tone="onDark" analytics="hero-primary">{action.label}</ButtonLink>}
        art={<WorldThumb view="studio" />}
      />

      <Section surface="deep" eyebrow={STEPS.eyebrow} title={STEPS.title} lead={STEPS.lead}>
        <ol className={s.steps}>
          {STEPS.items.map((step, i) => (
            <li key={step.label} className={s.step}>
              <div className={s.copy}>
                <p className={s.kicker}>{ordinal(i)} / {step.label}</p>
                <h3 className={s.heading}>{step.heading}</h3>
                <p className={s.body}>{step.body}</p>
                {step.action ? <ButtonLink href={step.action.href} tone="secondary">{step.action.label}</ButtonLink> : null}
              </div>
              {step.record ? (
                <RecordCard
                  as="h4"
                  kind={step.record.kind}
                  label={step.record.title}
                >
                  <p className={s.meta}>{step.record.meta}</p>
                  <p className={s.recordSource}>
                    <a className={s.recordLink} href={step.record.url} target="_blank" rel="noopener noreferrer">
                      {step.record.linkLabel}<span className={s.visuallyHidden}> (opens in a new tab)</span>
                    </a>
                  </p>
                </RecordCard>
              ) : step.purpose ? (
                <RecordCard as="h4" kind={step.purpose.kind} label={step.purpose.label} />
              ) : null}
            </li>
          ))}
        </ol>
      </Section>

      <Section surface="deep" eyebrow={SAMPLE.eyebrow} title={SAMPLE.title} lead={SAMPLE.lead}>
        <div className={s.sample}>
          <CorpusStats
            stats={[
              { label: SAMPLE.stats.records, value: stats.records },
              { label: SAMPLE.stats.relations, value: stats.relations },
              { label: SAMPLE.stats.sources, value: stats.sources.total },
            ]}
          />
          <Link className={s.textLink} href={SAMPLE.link.href} prefetch={false}>{SAMPLE.link.label}</Link>
        </div>
      </Section>

      <Section surface="deep" eyebrow={NEXT.eyebrow} title={NEXT.title}>
        <ul className={s.next}>
          {NEXT.items.map((item) => (
            <li key={item.href} className={s.nextItem}>
              <Link className={s.nextLink} href={item.href} prefetch={false}>
                <span className={s.nextTitle}>{item.title} <span aria-hidden="true">→</span></span>
                <span className={s.nextText}>{item.text}</span>
              </Link>
            </li>
          ))}
        </ul>
      </Section>

      <FinalCta title={FINAL.title} tone="deep" />
    </>
  );
}

export default function Studio() {
  return (
    <V34Page route="studio">
      <RouteJsonLd route="studio" />
      <StudioBody />
    </V34Page>
  );
}
