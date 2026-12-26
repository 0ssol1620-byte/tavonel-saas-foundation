import { Section } from "@/components/v34/ui/section";
import { LOCAL_CLIENT_SETUP, REMOTE_CLIENT_SETUP, type ClientSetupEntry } from "@/lib/developer-snippets";
import { MCP_LIVE_TOOL_COUNT_WORD, MCP_TOOL_COUNT_WORD } from "@/lib/mcp-tools";
import { ClientTabs } from "./client-tabs";
import { CodeBlock } from "./code-block";
import s from "./code-block.module.css";

const tabs = (entries: readonly ClientSetupEntry[], kind: string) => entries.map((entry) => ({
  name: entry.client,
  content: (
    <>
      <p className={s.note}>{entry.where}</p>
      {entry.snippets.map((snippet) => (
        <CodeBlock key={snippet.language} label={`${entry.client} ${kind} setup, ${snippet.language}`} language={snippet.language} body={snippet.body} />
      ))}
    </>
  ),
}));

/**
 * Copy, paste, connected: the block /connect and /developers share. The remote group is printed only
 * while the deployment serves the endpoint (WO-REL-4).
 */
export function ClientSetup({ remoteOpen }: { remoteOpen: boolean }) {
  return (
    <Section surface="deep" eyebrow="Quick setup" title="Copy the block for your client.">
      <div className={s.setup}>
        <div className={s.group}>
          <h3 className={s.groupTitle}>Local server</h3>
          <p className={s.note}>Runs on your machine with {MCP_TOOL_COUNT_WORD} read-only tools. Needs Node and an API key with read scopes.</p>
          <ClientTabs label="Client for the local server" tabs={tabs(LOCAL_CLIENT_SETUP, "local")} />
        </div>
        {remoteOpen ? (
          <div className={s.group}>
            <h3 className={s.groupTitle}>Remote connector (sign in with OAuth)</h3>
            <p className={s.note}>Connects by URL with {MCP_LIVE_TOOL_COUNT_WORD} read-only tools, with nothing to install. For owners and admins of a workspace on a paid plan or the free evaluation.</p>
            <ClientTabs label="Client for the remote connector" tabs={tabs(REMOTE_CLIENT_SETUP, "remote")} />
          </div>
        ) : null}
      </div>
    </Section>
  );
}
