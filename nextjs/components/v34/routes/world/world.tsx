import Link from "next/link";
import PublicPackageProof from "@/components/public-package-proof";
import V34Page from "@/components/v34/shell/v34-page";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { CorpusStats } from "@/components/v34/ui/corpus-stats";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { Section } from "@/components/v34/ui/section";
import { WorldInstrument } from "@/components/v34/world/world-instrument";
import { exploreSampleArtifact, exploreSampleDocuments } from "@/lib/explore-sample";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "@/lib/v34/public-corpus";
import { v34Route } from "@/lib/v34/routes";
import { CATALOG_LABEL, DOMAINS, FINAL, HERO, INSTRUMENT, NEXT, SHARED_EXPLORER, SOURCES } from "./world-content";
import s from "./world.module.css";

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function WorldBody() {
  const corpus = readPublicCorpus();
  const stats = PUBLIC_CORPUS_STATS(corpus);
  const loaded = Object.values(corpus.sources).filter((source) => source[1] !== CATALOG_LABEL);
  const n = (value: number) => value.toLocaleString("en-US");
  const sourcesLead = `${n(stats.sources.total)} public sources in all: ${n(stats.sources.loaded)} source documents cited by the reference World and ${n(stats.sources.referenceOnly)} catalog references.`;
  return (
    <>
      {/* The interactive instrument is the hero's art: one corpus view, with no static thumb repeating it above. */}
      <Hero
        variant="split"
        surface="deep"
        dense
        eyebrow={HERO.eyebrow}
        title={v34Route("world").heading}
        lead={HERO.lead}
        art={
          <>
            <WorldInstrument variant="full" />
            <p className={s.instrumentNote}>{INSTRUMENT.note}</p>
            <p className={s.instrumentLinks}>
              <Link className={s.textLink} href={SHARED_EXPLORER.href} prefetch={false}>{SHARED_EXPLORER.label}</Link>
            </p>
          </>
        }
      />

      <Section surface="deep" eyebrow={DOMAINS.eyebrow} title={DOMAINS.title} lead={DOMAINS.lead}>
        <div className={s.stats}>
          <CorpusStats stats={stats.domains.map((d) => ({ label: d.domain, value: d.count }))} />
        </div>
      </Section>

      <Section surface="deep" title={SOURCES.title} lead={sourcesLead}>
        <ScrollTable
          label="Public sources cited by the reference World"
          columns={SOURCES.columns}
          rows={loaded.map(([label, revision, url, note]) => [
            label,
            revision,
            note,
            <a key={url} className={s.sourceLink} href={url} target="_blank" rel="noopener noreferrer" aria-label={`${SOURCES.linkLabel}: ${label} (opens in a new tab)`}>
              {SOURCES.linkLabel}
            </a>,
          ])}
        />
        <p className={s.tableNote}>
          {loaded.length.toLocaleString("en-US")} of {stats.sources.total.toLocaleString("en-US")} public sources
          are source documents the curated records cite. The other {stats.sources.referenceOnly.toLocaleString("en-US")} are
          catalog entries that name a public data publisher.
        </p>
      </Section>

      {/*
        The emitted files of the public sample, ported from the former compiled-world page as they
        were (lead decision 9). The section keeps its own id, heading and ground, so a link to
        #public-package-proof lands on it here.
      */}
      <Section surface="deep">
        <PublicPackageProof artifact={exploreSampleArtifact} sources={exploreSampleDocuments} runtime={exploreSampleArtifact.coreExecution.runtime} />
      </Section>

      <Section surface="deep" eyebrow={NEXT.eyebrow} title={NEXT.title} lead={NEXT.lead}>
        <div className={s.actions}>
          <ButtonLink href={NEXT.primary.href} tone="onDark">{NEXT.primary.label}</ButtonLink>
          <ButtonLink href={NEXT.secondary.href} tone="secondary">{NEXT.secondary.label}</ButtonLink>
        </div>
      </Section>

      <FinalCta title={FINAL.title} cta={FINAL.cta} tone="deep" />
    </>
  );
}

export default function World() {
  return (
    <V34Page route="world">
      <RouteJsonLd route="world" />
      <WorldBody />
    </V34Page>
  );
}
