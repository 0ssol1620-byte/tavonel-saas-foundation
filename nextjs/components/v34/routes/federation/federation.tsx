import { WorldThumb } from "@/components/v34/bands/world-thumb";
import V34Page from "@/components/v34/shell/v34-page";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { Section } from "@/components/v34/ui/section";
import { v34Route } from "@/lib/v34/routes";
import s from "./federation.module.css";

const record = v34Route("federation");
const WORLD = v34Route("world").path;
const SECURITY = v34Route("security").path;

const OWNERSHIP = [
  { title: "Provenance", text: "Keep the source identity, the origin World, the revision and the license or grant." },
  { title: "Permissions", text: "Receiving a reference grants no read access to the source behind it." },
  { title: "Versioning", text: "State whether the recipient follows updates or pins a version." },
  { title: "Revocation", text: "Future reads are denied, and the agreement says what happens to copies already made." },
  { title: "Conflict", text: "Two Worlds can disagree, and each keeps its own record without a single global ontology." },
] as const;

const TERMS = [
  ["Scope", "Which records the grant covers."],
  ["Access", "Whether the recipient reads or also imports."],
  ["Version", "A pinned release, or a followed channel."],
  ["Expiry", "When the grant ends."],
  ["Revocation", "What changes for future retrieval."],
] as const;

export function FederationBody() {
  return (
    <>
      <Hero
        variant="split"
        surface="deep"
        eyebrow={record.ogLabel}
        title={record.heading}
        lead={record.description}
        actions={<ButtonLink href={WORLD} tone="onDark">Inspect a public reference World</ButtonLink>}
        art={<WorldThumb view="federation" />}
      />

      <Section surface="deep" eyebrow="The agreement" title="A selective exchange" lead="One World publishes a view, a grant sets its terms, and another World receives it.">
        <ScrollTable label="Terms of an exchange agreement" columns={["Term", "What it decides"]} rows={TERMS} />
      </Section>

      <Section surface="deep" eyebrow="Ownership" title="Keep ownership clear" lead="A cross-World reference needs more than an invitation link.">
        <ul className={`${s.list} ${s.three}`}>
          {OWNERSHIP.map((o) => (
            <li key={o.title} className={s.item}>
              <h3 className={s.itemTitle}>{o.title}</h3>
              <p className={s.itemText}>{o.text}</p>
            </li>
          ))}
        </ul>
      </Section>

      <FinalCta tone="deep" title="Review the security boundary." cta={{ href: SECURITY, label: "Read about security" }} />
    </>
  );
}

export default function Federation() {
  return (
    <V34Page route="federation">
      <RouteJsonLd route="federation" />
      <FederationBody />
    </V34Page>
  );
}
