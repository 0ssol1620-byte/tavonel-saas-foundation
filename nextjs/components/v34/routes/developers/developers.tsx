import Link from "next/link";
import type { Route } from "next";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import V34Page from "@/components/v34/shell/v34-page";
import { TrackedLink } from "@/components/tracked-link";
import { Bridge } from "@/components/v34/ui/bridge";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { RecordCard } from "@/components/v34/ui/record-card";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { Section } from "@/components/v34/ui/section";
import { ToolList } from "@/components/v34/ui/tool-list";
import { activationPolicy } from "@/lib/activation-policy";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { FIRST_CALL_OPERATION, FIRST_CALL_SNIPPETS, MCP_PACKAGE_SPEC } from "@/lib/developer-snippets";
import { DEVELOPER_FILES, DEVELOPER_FILE_COUNT_WORD, MCP_LIVE_EXTENSION_COUNT_WORD, MCP_LIVE_TOOL_COUNT_WORD, MCP_TOOL_COUNT_WORD } from "@/lib/mcp-tools";
import { PACKAGE_CONTENTS } from "@/lib/package-contents";
import { remoteMcpEnabled } from "@/lib/remote-mcp";
import { signedProductDemo } from "@/lib/signed-product-demo";
import { SampleFrame } from "../enterprise/sample-frame";
import { v34Route } from "@/lib/v34/routes";
import { ClientSetup } from "./client-setup";
import { CodeBlock } from "./code-block";
import {
  BRIDGE, CHANNEL_FILE, DOCS_MCP_HREF, FILES, FINAL, FIRST_READ, HERO, JOURNEY, NEXT, OPENAPI_HREF,
  PACKAGE, PATHS, README_FILE, TOOLS, WORKSPACE_HREF,
} from "./developers-content";
import s from "./developers.module.css";


const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** "01", "02", ... counted from the list position. */
const ordinal = (index: number) => String(index + 1).padStart(2, "0");

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function DevelopersBody() {
  const record = v34Route("developers");
  const countWord = MCP_TOOL_COUNT_WORD;
  const gateClosed = !activationPolicy.customerData.enabled;
  const { path, scope, mcpTool } = FIRST_CALL_OPERATION;
  return (
    <>
      <Hero
        variant="split"
        surface="deep"
        eyebrow={record.ogLabel}
        title={record.heading}
        lead={record.description}
        actions={(
          <>
            <ButtonLink href={HERO.primary.href} tone="onDark">{HERO.primary.label}</ButtonLink>
            <ButtonLink href={HERO.secondary.href} tone="secondary">{HERO.secondary.label}</ButtonLink>
          </>
        )}
        art={<SampleFrame demo={signedProductDemo} caption={HERO.figure} />}
      />

      <ClientSetup remoteOpen={remoteMcpEnabled()} />

      <Section surface="deep" eyebrow={PATHS.eyebrow} title={PATHS.title}>
        <div className={s.paths}>
          <RecordCard kind={PATHS.live.kind} label={PATHS.live.label}>
            <p className={s.cardText}>
              Read the active World over HTTP, or give an agent the read-only MCP server: {countWord} tools that read
              sources, Worlds, objects, relations and evidence. Run it from npm with <code className={s.inlineCode}>npx -y {MCP_PACKAGE_SPEC}</code>{" "}
              or from the digest-pinned download.{remoteMcpEnabled() ? <> The remote connector at <code className={s.inlineCode}>/api/mcp</code> serves {MCP_LIVE_TOOL_COUNT_WORD} read-only tools live: the {countWord} core reads plus {MCP_LIVE_EXTENSION_COUNT_WORD} extension reads.</> : null} Always the current active revision, with no copy to keep in step.
            </p>
            <p className={s.cardNote}>{PATHS.live.detail}</p>
          </RecordCard>
          <RecordCard kind={PATHS.portable.kind} label={PATHS.portable.label}>
            <p className={s.cardText}>{PATHS.portable.body}</p>
            <p className={s.cardNote}>{PATHS.portable.detail}</p>
          </RecordCard>
          <RecordCard kind={PATHS.human.kind} label={PATHS.human.label}>
            <p className={s.cardText}>{PATHS.human.body}</p>
            <p className={s.cardNote}>{PATHS.human.detail}</p>
          </RecordCard>
        </div>
      </Section>

      <Section surface="deep" eyebrow={JOURNEY.eyebrow} title={JOURNEY.title}>
        <ol className={s.steps}>
          {JOURNEY.items.map((step, index) => (
            <li key={step.title} className={s.step}>
              <p className={s.stepNo}>{ordinal(index)}</p>
              <div className={s.stepBody}>
                <h3 className={s.stepTitle}>{step.title}</h3>
                <p className={s.stepText}>{step.text}</p>
              </div>
            </li>
          ))}
        </ol>
        {gateClosed ? (
          <p className={s.notice} role="status" data-capability-gate="customerData">
            <strong>{JOURNEY.gate}</strong> {activationPolicy.customerData.reason}{" "}
            <Link className={s.sentenceLink} href={v34Route("contact").path} prefetch={false}>{JOURNEY.request}</Link>{" "}
            <Link className={s.sentenceLink} href={EXPLORE_CTA.href as Route} prefetch={false}>{EXPLORE_CTA.label}</Link>
          </p>
        ) : null}
      </Section>

      <Section
        surface="deep"
        eyebrow={FIRST_READ.eyebrow}
        title={FIRST_READ.title}
        lead={<>All four perform <code className={s.inlineCode}>GET /api/v1{path}</code> with a key scoped <code className={s.inlineCode}>{scope}</code>.</>}
      >
        <div className={s.samples}>
          {FIRST_CALL_SNIPPETS.map((snippet) => (
            <CodeBlock key={snippet.label} label={`First request in ${snippet.label}`} language={snippet.label} body={snippet.body} />
          ))}
        </div>
        <p className={s.sampleNote}>
          {FIRST_READ.note} <code className={s.inlineCode}>{mcpTool}</code>. {FIRST_READ.keys}{" "}
          <Link className={s.sentenceLink} href={WORKSPACE_HREF} prefetch={false}>{FIRST_READ.keysLink}</Link>
        </p>
      </Section>

      <Section
        surface="dark"
        eyebrow={TOOLS.eyebrow}
        title={TOOLS.title}
        lead={<>{TOOLS.lead}{remoteMcpEnabled() ? <> The remote connector at <code className={s.inlineCode}>/api/mcp</code> serves {MCP_LIVE_EXTENSION_COUNT_WORD} extension reads live beside these core reads, {MCP_LIVE_TOOL_COUNT_WORD} read-only tools in all, and none of them writes.</> : null}</>}
      >
        <ToolList />
        <p className={s.sectionLink}>
          <Link className={s.inlineLink} href={v34Route("connect").path} prefetch={false}>{TOOLS.link}</Link>
          <Link className={s.inlineLink} href={DOCS_MCP_HREF} prefetch={false}>{TOOLS.reference}</Link>
        </p>
      </Section>

      <Section
        surface="deep"
        eyebrow={FILES.eyebrow}
        title={FILES.title}
        lead={`${capitalize(DEVELOPER_FILE_COUNT_WORD)} files, each listed with its sha256 in the distribution record.`}
      >
        <ul className={s.files} aria-label={FILES.table}>
          {DEVELOPER_FILES.map(({ key, file, purpose }) => (
            <li key={key} className={s.file}>
              {key === "mcp" ? (
                <TrackedLink className={s.fileLink} event="developer_mcp_started" href={`/developer/${file}`} download>{file}</TrackedLink>
              ) : (
                <a className={s.fileLink} href={`/developer/${file}`} download>{file}</a>
              )}
              <span className={s.filePurpose}>{purpose}</span>
            </li>
          ))}
        </ul>
        <ul className={s.fileLinks}>
          <li><TrackedLink className={s.inlineLink} event="developer_api_started" href={OPENAPI_HREF}>{FILES.links.openapi}</TrackedLink></li>
          <li><a className={s.inlineLink} href={CHANNEL_FILE}>{FILES.links.channel}</a></li>
          <li><a className={s.inlineLink} href={README_FILE}>{FILES.links.readme}</a></li>
        </ul>
      </Section>

      <Section surface="deep" eyebrow={PACKAGE.eyebrow} title={PACKAGE.title} lead={PACKAGE.lead}>
        <ScrollTable
          label={PACKAGE.table}
          columns={PACKAGE.columns}
          rows={PACKAGE_CONTENTS.map(([file, purpose]) => [<code key={file} className={s.path}>{file}</code>, purpose])}
        />
      </Section>

      <Section surface="deep" eyebrow={NEXT.eyebrow} title={NEXT.title}>
        <ul className={s.next}>
          {NEXT.items.map((item) => (
            <li key={item.href} className={s.nextItem}>
              <Link className={s.nextLink} href={item.href as Route} prefetch={false}>
                <span className={s.nextTitle}>{item.title} <span aria-hidden="true">→</span></span>
                <span className={s.nextText}>{item.text}</span>
              </Link>
            </li>
          ))}
        </ul>
      </Section>

      <Bridge tone="deep" title={BRIDGE.title} text={BRIDGE.text} href={BRIDGE.href} label={BRIDGE.label} />
      <FinalCta title={FINAL.title} cta={FINAL.cta} tone="deep" />
    </>
  );
}

export default function Developers() {
  return (
    <V34Page route="developers">
      <RouteJsonLd route="developers" />
      <DevelopersBody />
    </V34Page>
  );
}
