import Link from "next/link";
import type { Route } from "next";
import type { ReactNode } from "react";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { CodeBlock } from "@/components/v34/routes/developers/code-block";
import { buildConnectPageModel, primaryRemoteArtifact, type Artifact, type HostSetup } from "@/lib/connect/host-setup";
import { TAVONEL_DISPLAY_NAME } from "@/lib/connect/host-setup";
import type { BridgeRelease } from "@/lib/connect/bridge-release";
import type { ConnectLocale } from "@/lib/connect/consent-locale";
import { AGENT_COPY, type AgentCopy } from "./copy";
import { ARTIFACT_KO, CAPABILITY_NOTES_KO } from "./host-copy-ko";
import { CopyButton } from "./copy-button";
import s from "./agent-page.module.css";

/*
  WO-CN-12A (read access cards) and WO-CN-12B (bridge install). A server component: the page needs no script except the copy
  button. Every command, link and step comes from lib/connect/host-setup.ts; this file only chooses what to show first.

  Order of trust on a card: the first artifact the builder marks verified is the one shown; anything marked unverified sits in a
  closed disclosure with its tag and the builder's note, and is never the first thing a person sees.
*/

const CHANNEL_PATH = "/developer/channel.json";
const README_PATH = "/developer/README.md";
const EXPLORE_PATH = "/explore" as Route;
const CONTACT_PATH = "/contact" as Route;
const DOCS_MCP_PATH = "/docs/mcp" as Route;
const CONNECT_PATH = "/connect" as Route;
const WORKSPACE_PATH = "/workspace" as Route;
const DEVICE_PATH = "/connect/device" as Route;

/** A link a person is asked to open must be one of these schemes; the builder is trusted, a page that renders it still checks. */
const SAFE_LINK = /^(?:https:\/\/|cursor:\/\/)/;

const LANGUAGE: Record<string, string> = { command: "Terminal", json: "JSON", toml: "TOML" };

function stepsFor(artifact: Extract<Artifact, { format: "steps" }>, locale: ConnectLocale, serverUrl: string): readonly string[] {
  if (locale === "en") return artifact.steps;
  const korean = ARTIFACT_KO[artifact.id]?.steps;
  if (!korean) throw new Error(`no Korean steps for ${artifact.id}`);
  return korean.map((step) => step.replaceAll("{url}", serverUrl).replaceAll("{name}", TAVONEL_DISPLAY_NAME));
}

function labelOf(artifact: Artifact, locale: ConnectLocale): string {
  if (locale === "en") return artifact.label;
  const ko = ARTIFACT_KO[artifact.id];
  if (!ko) throw new Error(`no Korean label for ${artifact.id}`);
  return ko.label;
}

function noteOf(artifact: Artifact, locale: ConnectLocale): string | undefined {
  if (locale === "en") return artifact.note;
  if (!artifact.note) return undefined;
  const note = ARTIFACT_KO[artifact.id]?.note;
  if (!note) throw new Error(`no Korean note for ${artifact.id}`);
  return note;
}

function fileHintOf(artifact: Artifact, locale: ConnectLocale): string | undefined {
  if (artifact.format !== "json" && artifact.format !== "toml") return undefined;
  if (locale === "ko") return ARTIFACT_KO[artifact.id]?.fileHint ?? artifact.fileHint;
  return artifact.fileHint;
}

function ArtifactView({ artifact, copy, locale, serverUrl }: { artifact: Artifact; copy: AgentCopy; locale: ConnectLocale; serverUrl: string }) {
  const label = labelOf(artifact, locale);
  const note = noteOf(artifact, locale);
  const hint = fileHintOf(artifact, locale);
  return (
    <div className={s.block}>
      <p className={s.blockLabel}>{label}</p>
      {note ? <p className={s.note}>{note}</p> : null}
      {artifact.format === "steps" ? (
        <ol className={s.steps}>{stepsFor(artifact, locale, serverUrl).map((step) => <li key={step}>{step}</li>)}</ol>
      ) : artifact.format === "link" ? (
        SAFE_LINK.test(artifact.body)
          ? <a className={s.openLink} href={artifact.body}>{copy.hosts.open}: {label}</a>
          : null
      ) : (
        <>
          {hint ? <p className={s.fileHint}>{copy.hosts.fileHint}: {hint}</p> : null}
          <CodeBlock label={label} language={LANGUAGE[artifact.format] ?? artifact.format} body={artifact.body} />
          <CopyButton text={artifact.body} label={label} copy={copy.hosts.copy} copied={copy.hosts.copied} failed={copy.hosts.copyFailed} />
        </>
      )}
    </div>
  );
}

function HostCard({ setup, copy, locale, serverUrl, remoteOpen }: { setup: HostSetup; copy: AgentCopy; locale: ConnectLocale; serverUrl: string; remoteOpen: boolean }) {
  const primary = primaryRemoteArtifact(setup);
  const verified = setup.remote.filter((artifact) => artifact.verification === "verified");
  const unverified = setup.remote.filter((artifact) => artifact.verification === "unverified");
  const followUps = verified.filter((artifact) => artifact !== primary && artifact.id.endsWith("-login"));
  const alternatives = verified.filter((artifact) => artifact !== primary && !followUps.includes(artifact));
  const notes = locale === "ko" ? CAPABILITY_NOTES_KO[setup.host] : setup.capability.notes;
  const checked = primary?.verifiedOn ?? setup.capability.verifiedOn;
  const hostName = copy.hostLabel[setup.host];
  const headingId = `host-${setup.host}-title`;
  return (
    <li id={`host-${setup.host}`} className={s.card}>
      <article aria-labelledby={headingId} className={s.block}>
        <header className={s.cardHead}>
          <h3 id={headingId} className={s.cardTitle}>{hostName}</h3>
          <p className={s.checked}>{copy.hosts.checked(checked)}</p>
        </header>
        <dl className={s.facts} aria-label={copy.hosts.factsLabel}>
          <div className={s.fact}><dt>{copy.hosts.askRow}</dt><dd>{copy.hosts.value[setup.capability.canUseRemoteMcp]}</dd></div>
          <div className={s.fact}><dt>{copy.hosts.filesRow}</dt><dd>{copy.hosts.value[setup.capability.canRunLocalMcp]}</dd></div>
        </dl>

        {remoteOpen ? (
          <>
            {primary ? <ArtifactView artifact={primary} copy={copy} locale={locale} serverUrl={serverUrl} /> : null}
            {followUps.map((artifact) => <ArtifactView key={artifact.id} artifact={artifact} copy={copy} locale={locale} serverUrl={serverUrl} />)}
            {setup.host === "chatgpt" ? <p className={s.note}>{copy.hosts.chatgptPlans}</p> : null}
            {setup.host === "chatgpt" ? (
              <p className={s.note}>{copy.hosts.chatgptFiles} <Link className={s.inlineLink} href={WORKSPACE_PATH} prefetch={false}>{copy.hosts.webUploader}</Link></p>
            ) : null}
            <p className={s.note}>{copy.hosts.afterSignIn}</p>
            <p className={s.note}>{copy.hosts.firstQuestionLabel}: <q lang={locale}>{copy.hosts.firstQuestion}</q></p>
            {alternatives.length > 0 ? (
              <details className={s.details}>
                <summary className={s.summary}>{copy.hosts.moreWays}</summary>
                <div className={s.detailsBody}>
                  {alternatives.map((artifact) => <ArtifactView key={artifact.id} artifact={artifact} copy={copy} locale={locale} serverUrl={serverUrl} />)}
                </div>
              </details>
            ) : null}
            {unverified.length > 0 ? (
              <details className={s.details}>
                <summary className={s.summary}>{copy.hosts.unverifiedTitle}</summary>
                <div className={s.detailsBody}>
                  {unverified.map((artifact) => (
                    <div key={artifact.id} className={s.block}>
                      <p><span className={s.tag}>{copy.hosts.unverifiedTag}</span></p>
                      <ArtifactView artifact={artifact} copy={copy} locale={locale} serverUrl={serverUrl} />
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
          </>
        ) : null}

        <details className={s.details}>
          <summary className={s.summary}>{copy.hosts.requirements}</summary>
          <div className={s.detailsBody}>
            {setup.prerequisites.length === 0 ? <p className={s.note}>{copy.hosts.noRequirements}</p> : (
              <div className={s.requirements}>
                {setup.prerequisites.map((item) => <blockquote key={item.text} lang="en" className={s.quote}>{item.text}</blockquote>)}
                <p className={s.note}>{copy.hosts.requirementsNote(setup.prerequisites[0]!.verifiedOn)}</p>
              </div>
            )}
            <ul className={s.reqList}>{notes.map((note) => <li key={note}>{note}</li>)}</ul>
          </div>
        </details>
      </article>
    </li>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return <code className={s.code}>{children}</code>;
}

function BridgeSection({ copy, locale, release, deviceLoginOpen, hosts, statusPanel }: {
  copy: AgentCopy;
  locale: ConnectLocale;
  release: BridgeRelease;
  deviceLoginOpen: boolean;
  hosts: readonly HostSetup[];
  statusPanel?: ReactNode;
}) {
  const b = copy.bridge;
  const hostsWithLocal = hosts.filter((host) => host.local.artifacts.length > 0);
  return (
    <Section surface="deep" id="bridge" eyebrow={b.statusLabel} title={b.title} lead={b.lead}>
      <p className={s.statusRow}>
        <span className={s.tag}>{release.released ? b.published(release.version) : b.notPublished}</span>
        {release.released ? null : <span>{b.unsigned}</span>}
      </p>
      <ul className={s.reqList}>
        <li>{b.requirements.windows}</li>
        {release.minimumPython ? <li>{b.requirements.python(release.minimumPython)}</li> : null}
        <li>{b.requirements.hosts}</li>
        {release.released ? <li>{b.unsigned}</li> : null}
      </ul>

      <h3 className={s.stepTitle}>{b.stepsTitle}</h3>
      <ol className={s.bridgeSteps}>
        <li className={s.bridgeStep}>
          <span className={s.stepNo} aria-hidden="true">1</span>
          <h4 className={s.stepTitle}>{b.steps.python.title}</h4>
          <p className={s.stepText}>{b.steps.python.text}</p>
          <div className={s.stepExtra}>
            <CodeBlock label={b.steps.python.title} language="Terminal" body={b.steps.python.command} />
          </div>
        </li>
        <li className={s.bridgeStep}>
          <span className={s.stepNo} aria-hidden="true">2</span>
          <h4 className={s.stepTitle}>{b.steps.download.title}</h4>
          <p className={s.stepText}>{release.released ? b.steps.download.textYes : b.steps.download.textNot}</p>
          <div className={s.actions}>
            {release.released ? <a className={s.link} href={release.file.url} download>{b.steps.download.fileLink}</a> : null}
            <a className={s.link} href={README_PATH}>{b.steps.download.digestLink}</a>
            <a className={s.link} href={CHANNEL_PATH}>{b.steps.download.channelLink}</a>
          </div>
          {release.released ? <p className={s.note}><Mono>{release.file.sha256}</Mono></p> : null}
        </li>
        <li className={s.bridgeStep}>
          <span className={s.stepNo} aria-hidden="true">3</span>
          <h4 className={s.stepTitle}>{b.steps.register.title}</h4>
          <p className={s.stepText}>{release.released ? b.steps.register.textYes : b.steps.register.textNot}</p>
          {release.released ? (
            <div className={s.stepExtra}>
              <p className={s.note}>{b.steps.register.replace}</p>
              {hostsWithLocal.map((host) => (
                <div key={host.host} className={s.block}>
                  <p className={s.blockLabel}>{copy.hostLabel[host.host]}</p>
                  {host.local.artifacts.map((artifact) => (
                    <div key={artifact.id} className={s.block}>
                      {artifact.verification === "unverified" ? <p><span className={s.tag}>{copy.hosts.unverifiedTag}</span></p> : null}
                      <ArtifactView artifact={artifact} copy={copy} locale={locale} serverUrl="" />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </li>
        <li className={s.bridgeStep}>
          <span className={s.stepNo} aria-hidden="true">4</span>
          <h4 className={s.stepTitle}>{b.steps.signIn.title}</h4>
          <p className={s.stepText}>{deviceLoginOpen ? b.steps.signIn.textOpen : b.steps.signIn.textClosed}</p>
          {deviceLoginOpen ? <div className={s.actions}><Link className={s.link} href={DEVICE_PATH} prefetch={false}>{b.steps.signIn.link}</Link></div> : null}
        </li>
        <li className={s.bridgeStep}>
          <span className={s.stepNo} aria-hidden="true">5</span>
          <h4 className={s.stepTitle}>{b.steps.folder.title}</h4>
          <p className={s.stepText}>{b.steps.folder.text}</p>
        </li>
      </ol>

      {release.released ? (
        <div className={s.actions}>
          <ButtonLink href={release.file.url} tone="onDark">{b.ctaYes.primary}</ButtonLink>
          <ButtonLink href={README_PATH} tone="secondary">{b.ctaYes.secondary}</ButtonLink>
        </div>
      ) : (
        <>
          <div className={s.actions}>
            <ButtonLink href={WORKSPACE_PATH} tone="onDark">{b.ctaNot.primary}</ButtonLink>
            <ButtonLink href={CONTACT_PATH} tone="secondary">{b.ctaNot.secondary}</ButtonLink>
          </div>
          <p className={s.note}>{b.ctaNot.note}</p>
        </>
      )}
      {statusPanel}
    </Section>
  );
}

export type ConnectAgentPageProps = {
  locale: ConnectLocale;
  /** Whether TAVONEL's remote MCP endpoint is switched on (lib/remote-mcp.ts). Off: no card pretends there is something to add. */
  remoteOpen: boolean;
  release: BridgeRelease;
  /** Whether /connect/device is open; off: the sign-in step says it opens with the bridge. */
  deviceLoginOpen: boolean;
  /** Shown under the bridge steps; the fixture build puts the This-computer panel here. */
  statusPanel?: ReactNode;
  toolCount: { word: string; count: number };
};

/** The page body. The V34 frame, the metadata and the flag check belong to app/connect/agent/page.tsx. */
export function ConnectAgentBody({ locale, remoteOpen, release, deviceLoginOpen, statusPanel, toolCount }: ConnectAgentPageProps) {
  const copy = AGENT_COPY[locale];
  const model = buildConnectPageModel(
    release.released ? { bridge: { command: "python", args: ["-I", "PATH-TO-BRIDGE"] } } : {},
  );
  return (
    <div lang={locale}>
      <Hero
        variant="sub"
        surface="deep"
        eyebrow={copy.hero.eyebrow}
        title={copy.hero.title}
        lead={copy.hero.lead}
        actions={(
          <>
            <ButtonLink href="#apps" tone="onDark">{copy.hero.choose}</ButtonLink>
            <ButtonLink href={EXPLORE_PATH} tone="secondary">{copy.hero.sample}</ButtonLink>
            <a className={s.langLink} href={copy.languageSwitch.href} hrefLang={copy.languageSwitch.hreflang} lang={copy.languageSwitch.hreflang}>{copy.languageSwitch.label}</a>
          </>
        )}
      />
      <Section surface="deep" id="start" title={copy.start.title} lead={copy.start.lead}>
        <div className={s.actions}>
          <a className={s.link} href="#host-claude">{copy.start.pick}</a>
          <Link className={s.link} href={EXPLORE_PATH} prefetch={false}>{copy.sample.cta}</Link>
        </div>
        <p className={s.note}>{copy.sample.text}</p>
      </Section>

      <Section surface="deep" id="apps" title={copy.hosts.title} lead={copy.hosts.lead}>
        {remoteOpen ? null : <p className={s.notice} role="status">{copy.hosts.remoteOff}</p>}
        <ul className={s.cards}>
          {model.hosts.map((setup) => (
            <HostCard key={setup.host} setup={setup} copy={copy} locale={locale} serverUrl={model.serverUrl} remoteOpen={remoteOpen} />
          ))}
        </ul>
      </Section>

      <BridgeSection copy={copy} locale={locale} release={release} deviceLoginOpen={deviceLoginOpen} hosts={model.hosts} statusPanel={statusPanel} />

      <Section surface="deep" id="advanced">
        <details className={s.details}>
          <summary className={s.summary}>{copy.advanced.summary}</summary>
          <div className={s.detailsBody}>
            {/* The address of a switched-off endpoint is a way in that does not work: it is printed only while the remote switch is on. */}
            {remoteOpen ? (
              <dl className={s.dl}>
                <div><dt>{copy.advanced.urlLabel}</dt><dd><Mono>{model.serverUrl}</Mono></dd></div>
              </dl>
            ) : null}
            <p className={s.note}>{copy.advanced.what}</p>
            <p className={s.note}>{copy.advanced.readOnly(toolCount.word, toolCount.count)}</p>
            <p className={s.note}>{copy.advanced.local}</p>
            <div className={s.actions}>
              <Link className={s.link} href={DOCS_MCP_PATH} prefetch={false}>{copy.advanced.docs}</Link>
              <Link className={s.link} href={CONNECT_PATH} prefetch={false}>{copy.advanced.classic}</Link>
            </div>
          </div>
        </details>
      </Section>
    </div>
  );
}
