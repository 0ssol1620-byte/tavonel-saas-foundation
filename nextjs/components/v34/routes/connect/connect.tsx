import { Fragment } from "react";
import Link from "next/link";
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
import { Tag } from "@/components/v34/ui/tag";
import { ToolList } from "@/components/v34/ui/tool-list";
import { activationPolicy } from "@/lib/activation-policy";
import { OAUTH_CONNECTOR_PROVIDERS, OAUTH_CONNECTOR_SCOPES, type OAuthConnectorProvider } from "@/lib/connector-oauth";
import { configuredOAuthProviders } from "@/lib/connector-oauth-secrets";
import { worldRuleHosts } from "@/lib/connect/world-rules";
import { MCP_DOCTOR_COMMAND } from "@/lib/developer-snippets";
import { MCP_LIVE_EXTENSION_TOOLS, MCP_LIVE_TOOL_COUNT_WORD, MCP_TOOL_COUNT_WORD } from "@/lib/mcp-tools";
import { remoteMcpEnabled } from "@/lib/remote-mcp";
import { v34Route } from "@/lib/v34/routes";
import { ClientSetup } from "../developers/client-setup";
import { ClientTabs } from "../developers/client-tabs";
import { CodeBlock } from "../developers/code-block";
import setup from "../developers/code-block.module.css";
import {
  BRIDGE, CHANNEL_FILE, CLIENTS, DIAGRAM, EXPLORE_HREF, FINAL, HERO, REMOTE_TOOLS_TITLE, SERVER_FILE, SOURCES, SOURCE_AGENT_FILE,
  SOURCE_AGENT_RUNBOOK, STEPS, TOOLS, TRANSPORTS, WORKSPACE_HREF, WORLD_RULES,
} from "./connect-content";
import { AGENT_OPERATIONS, CONNECTORS, CUSTOMER_RUN } from "./connect-sources";
import s from "./connect.module.css";


/** "01", "02", ... counted from the list position. */
const ordinal = (index: number) => String(index + 1).padStart(2, "0");

/**
 * A provider the product connects to has a row here, or the page stops: the list cannot drift from the product.
 * WO-REL-4: a card is shown only for a provider this deployment can connect (`configured`), the same fact
 * /api/v1/oauth-connectors reports and the workspace panel already follows.
 */
function connectorRows(configured: readonly OAuthConnectorProvider[]) {
  return OAUTH_CONNECTOR_PROVIDERS.map((provider) => {
    const row = CONNECTORS.find((connector) => connector.provider === provider);
    if (!row) throw new Error(`/connect has no row for the OAuth provider "${provider}"`);
    return row;
  }).filter((row) => configured.includes(row.provider));
}

/*
  The connection as one drawing: where sources come from, the one place a person decides, and the
  direction a client reads in. It is HTML and CSS so that its words stay at reading size on a phone.
  Every name in it is one the page already prints below, and it follows the same facts: a connector
  only when this deployment can connect it, the remote transport only while it is open, and the
  access gate only while the deployment's policy keeps it closed.
*/
function ConnectTopology({ connectors, agentSources, clients, remoteOpen, gateClosed }: {
  connectors: readonly string[];
  agentSources: readonly string[];
  clients: readonly string[];
  remoteOpen: boolean;
  gateClosed: boolean;
}) {
  const transports = remoteOpen ? [TRANSPORTS.local[0], TRANSPORTS.remote[0]] : [TRANSPORTS.local[0]];
  const sources = [
    ...(connectors.length ? [{ name: DIAGRAM.connectors, items: connectors }] : []),
    { name: DIAGRAM.agent, items: agentSources },
  ];
  return (
    <figure className={s.topology} aria-label={DIAGRAM.label}>
      <div className={s.sourceColumn}>
        <ul className={s.sources}>
          {sources.map((source) => (
            <li key={source.name} className={s.node}>
              <b className={s.nodeName}>{source.name}</b>
              <span className={s.nodeDetail}>{source.items.join(", ")}</span>
            </li>
          ))}
        </ul>
        {gateClosed ? <p className={s.arranged}>{SOURCES.gate}</p> : null}
      </div>

      <ol className={s.pipeline}>
        {DIAGRAM.steps.map(([name, detail]) => (
          <li key={name} className={`${s.node} ${s.stage}`}>
            <b className={s.nodeName}>{name}</b>
            <span className={s.nodeDetail}>{detail}</span>
          </li>
        ))}
        <li className={`${s.node} ${s.stage} ${s.candidate}`}>
          <b className={s.nodeName}>{DIAGRAM.candidate}</b>
        </li>
        <li className={`${s.stage} ${s.approval}`}>{DIAGRAM.approval}</li>
        <li className={`${s.node} ${s.stage} ${s.active}`}>
          <b className={s.nodeName}>{DIAGRAM.active}</b>
        </li>
      </ol>

      <div className={s.readers}>
        <p className={s.direction}>{DIAGRAM.direction}</p>
        <ul className={s.transports}>
          {transports.map((transport) => <li key={transport} className={s.transport}>{transport}</li>)}
        </ul>
        <p className={s.node}>
          <b className={s.nodeName}>{DIAGRAM.clients}</b>
          <span className={s.nodeDetail}>{clients.join(", ")}</span>
        </p>
      </div>
    </figure>
  );
}

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function ConnectBody({ remoteOpen, oauthProviders = configuredOAuthProviders() }: {
  remoteOpen: boolean;
  oauthProviders?: readonly OAuthConnectorProvider[];
}) {
  const record = v34Route("connect");
  const countWord = MCP_TOOL_COUNT_WORD;
  const gateClosed = !activationPolicy.customerData.enabled;
  const connectors = connectorRows(oauthProviders);
  // ChatGPT reaches remote servers only, so it has a row while the remote endpoint is open and not otherwise.
  const clientRows = CLIENTS.rows.filter(([client]) => remoteOpen || client !== "ChatGPT");
  const legend = connectors.length ? SOURCES.legend : SOURCES.legend.filter(([term]) => term !== "Read-only");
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
        foot={(
          <ConnectTopology
            connectors={connectors.map((connector) => connector.name)}
            agentSources={CUSTOMER_RUN.map(([name]) => name)}
            clients={clientRows.map(([client]) => client)}
            remoteOpen={remoteOpen}
            gateClosed={gateClosed}
          />
        )}
      />

      <ClientSetup remoteOpen={remoteOpen} />

      <Section surface="deep" id={WORLD_RULES.anchor} eyebrow={WORLD_RULES.eyebrow} title={WORLD_RULES.title} lead={WORLD_RULES.lead}>
        <div className={setup.group}>
          <p className={setup.note}>{WORLD_RULES.note}</p>
          <ClientTabs
            label={WORLD_RULES.tabs}
            tabs={worldRuleHosts(remoteOpen).map(({ host, files }) => ({
              name: host,
              content: files.map((file) => (
                <Fragment key={file.filename}>
                  <p className={setup.note}>{file.where}</p>
                  <CodeBlock label={file.label} language={file.language} body={file.body} download={file.filename} />
                </Fragment>
              )),
            }))}
          />
        </div>
      </Section>

      <Section
        surface="deep"
        eyebrow={TRANSPORTS.eyebrow}
        title={TRANSPORTS.title}
        lead={remoteOpen ? `The local server serves the ${countWord} core read-only tools; the remote connector serves ${MCP_LIVE_TOOL_COUNT_WORD}.` : `The local server serves the ${countWord} read-only tools.`}
      >
        <ScrollTable
          label={TRANSPORTS.table}
          columns={TRANSPORTS.columns}
          rows={remoteOpen ? [TRANSPORTS.local, TRANSPORTS.remote] : [TRANSPORTS.local]}
        />
      </Section>

      <Section surface="connect" eyebrow={CLIENTS.eyebrow} title={CLIENTS.title} lead={CLIENTS.lead}>
        <p className={s.tagRow}><Tag kind="Configuration steps" /></p>
        <ScrollTable
          label={CLIENTS.table}
          columns={remoteOpen ? [...CLIENTS.columns, CLIENTS.urlColumn] : CLIENTS.columns}
          rows={clientRows.map(([client, local, url]) => (remoteOpen ? [client, local, url] : [client, local]))}
        />
      </Section>

      <Section surface="deep" eyebrow={STEPS.eyebrow} title={STEPS.title}>
        <div className={s.stepsLayout}>
          <ol className={s.steps}>
            {STEPS.items.map((step, index) => (
              <li key={step.title} className={s.step}>
                <p className={s.stepNo}>{ordinal(index)}</p>
                <div className={s.stepBody}>
                  <h3 className={s.stepTitle}>{step.title}</h3>
                  <p className={s.stepText}>{step.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <div className={s.stepAside}>
            <CodeBlock label={STEPS.check} language={STEPS.checkLanguage} body={MCP_DOCTOR_COMMAND} />
            <ul className={s.links}>
              <li><TrackedLink className={s.link} event="developer_mcp_started" href={SERVER_FILE} download>{STEPS.files.server}</TrackedLink></li>
              <li><a className={s.link} href={CHANNEL_FILE}>{STEPS.files.channel}</a></li>
              <li><Link className={s.link} href={WORKSPACE_HREF} prefetch={false}>{STEPS.files.workspace}</Link></li>
            </ul>
          </div>
        </div>
      </Section>

      <Section surface="dark" eyebrow={TOOLS.eyebrow} title={remoteOpen ? TOOLS.remoteTitle : TOOLS.title} lead={TOOLS.lead}>
        <ToolList />
        {remoteOpen ? (
          <>
            <h3 className={s.toolsMore}>{REMOTE_TOOLS_TITLE}</h3>
            <ToolList tools={MCP_LIVE_EXTENSION_TOOLS} />
          </>
        ) : null}
      </Section>

      <Section surface="deep" eyebrow={SOURCES.eyebrow} title={SOURCES.title} lead={SOURCES.lead}>
        {gateClosed ? (
          <p className={s.notice} role="status">
            <strong>{SOURCES.gate}</strong> {activationPolicy.customerData.reason}{" "}
            <Link className={s.inlineLink} href={v34Route("contact").path} prefetch={false}>{SOURCES.request}</Link>{" "}
            <Link className={s.inlineLink} href={EXPLORE_HREF} prefetch={false}>{SOURCES.explore}</Link>
          </p>
        ) : null}
        <dl className={s.legend}>
          {legend.map(([term, meaning]) => (
            <div key={term} className={s.legendItem}>
              <dt className={s.legendTerm}>{term}</dt>
              <dd className={s.legendMeaning}>{meaning}</dd>
            </div>
          ))}
        </dl>
        <div className={s.cards}>
          {connectors.map((connector) => (
            <RecordCard key={connector.provider} kind="Read-only" label={connector.name}>
              <p className={s.cardText}>{connector.description}</p>
              <details className={s.technical}>
                <summary className={s.summary}>{SOURCES.details}</summary>
                <dl className={s.facts}>
                  <div className={s.fact}><dt className={s.factTerm}>{SOURCES.scopes}</dt><dd className={s.factValue}><code>{(OAUTH_CONNECTOR_SCOPES[connector.provider] ?? []).join(" ")}</code></dd></div>
                  <div className={s.fact}><dt className={s.factTerm}>{SOURCES.writes}</dt><dd className={s.factValue}>{SOURCES.writesValue}</dd></div>
                  <div className={s.fact}><dt className={s.factTerm}>{SOURCES.deletion}</dt><dd className={s.factValue}>{connector.deletion}</dd></div>
                  <div className={s.fact}><dt className={s.factTerm}>{SOURCES.cursor}</dt><dd className={s.factValue}>{connector.cursor}</dd></div>
                </dl>
              </details>
            </RecordCard>
          ))}
          {CUSTOMER_RUN.map(([name, description]) => (
            <RecordCard key={name} kind="Customer-run" label={name}>
              <p className={s.cardText}>{description}</p>
            </RecordCard>
          ))}
        </div>
        <details className={s.agent}>
          <summary className={s.summary}>{SOURCES.agentTitle}</summary>
          <ScrollTable label={SOURCES.agentTable} columns={SOURCES.agentColumns} rows={AGENT_OPERATIONS} />
          <ul className={s.links}>
            <li><a className={s.link} href={SOURCE_AGENT_FILE} download>{SOURCES.agentDownload}</a></li>
            <li><a className={s.link} href={SOURCE_AGENT_RUNBOOK}>{SOURCES.agentRunbook}</a></li>
          </ul>
        </details>
      </Section>

      <Bridge tone="deep" title={BRIDGE.title} text={BRIDGE.text} href={BRIDGE.href} label={BRIDGE.label} />
      <FinalCta title={FINAL.title} cta={FINAL.cta} tone="deep" />
    </>
  );
}

export default function Connect({ remoteOpen = remoteMcpEnabled() }: { remoteOpen?: boolean } = {}) {
  return (
    <V34Page route="connect">
      <RouteJsonLd route="connect" />
      <ConnectBody remoteOpen={remoteOpen} />
    </V34Page>
  );
}
