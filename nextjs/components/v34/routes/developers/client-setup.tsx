import Link from "next/link";
import type { Route } from "next";
import { Section } from "@/components/v34/ui/section";
import { LOCAL_CLIENT_SETUP, REMOTE_CLIENT_SETUP, type ClientSetupEntry } from "@/lib/developer-snippets";
import { MCP_LIVE_TOOL_COUNT_WORD, MCP_TOOL_COUNT_WORD, spellNumber } from "@/lib/mcp-tools";
import { WORKFLOW_COHORT_MAX, workflowMcpEnabled } from "@/lib/workflow-mcp";
import { WORKFLOW_APPROVAL_PAGE_PATH } from "@/lib/workflow-mcp-paths";
import { ClientTabs } from "./client-tabs";
import { CodeBlock } from "./code-block";
import s from "./code-block.module.css";
import page from "./developers.module.css";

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
 * while the deployment serves the endpoint (WO-REL-4), and the Workflow Control MCP note only while
 * that endpoint is on.
 */
export function ClientSetup({ remoteOpen, workflowOpen = workflowMcpEnabled() }: { remoteOpen: boolean; workflowOpen?: boolean }) {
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
            <p className={s.note}>The endpoint is <code>https://tavonel.com/api/mcp</code>, with <code>/api</code> in the path; <code>tavonel.com/mcp</code> returns a 404 error.</p>
            <ClientTabs label="Client for the remote connector" tabs={tabs(REMOTE_CLIENT_SETUP, "remote")} />
          </div>
        ) : null}
        {workflowOpen ? (
          <div className={s.group}>
            <h3 className={s.groupTitle}>Workflow Control MCP (pilot)</h3>
            <p className={s.note}>A separate connector at <code>https://tavonel.com/api/mcp-workflow</code>, with its own OAuth sign-in. A workspace owner or admin on a paid plan approves the connection.</p>
            <p className={s.note}>It is a pilot for at most {spellNumber(WORKFLOW_COHORT_MAX)} workspaces we name; other workspaces get a 404 error.</p>
            <p className={s.note}>A compile starts only after a person approves it on the <Link className={page.sentenceLink} href={WORKFLOW_APPROVAL_PAGE_PATH as Route} prefetch={false}>workflow approval page</Link>.</p>
            <p className={s.note}>Remote MCP connectors cannot scan your local disk. Add files in the workspace or with the source agent.</p>
          </div>
        ) : null}
      </div>
    </Section>
  );
}
