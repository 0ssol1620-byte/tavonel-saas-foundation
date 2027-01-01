import type { Route } from "next";
import { MCP_PACKAGE_SPEC } from "@/lib/developer-snippets";
import { v34Route, type V34RouteKey } from "@/lib/v34/routes";

/*
  The words of the connect page that are not computed. The page title and lead are the registry's.
  The tool count and names come from lib/mcp-tools.ts, the config block from lib/developer-snippets.ts,
  the endpoint's state from lib/remote-mcp.ts and the connector scopes from lib/connector-oauth.ts.
  There is no number here: step numbers are counted from list position.
*/

/** A destination is a registry key, resolved here; the page test fails if it names a held route. */
const to = (key: V34RouteKey): Route => v34Route(key).path;

/** Retained public pages outside the registry; the page test checks that each one exists. */
export const MCP_DOCS_HREF = "/docs/mcp" as Route;
export const WORKSPACE_HREF = "/workspace" satisfies Route;
export const EXPLORE_HREF = "/explore" satisfies Route;
/** Static files under public/developer/, served as they are. */
export const SERVER_FILE = "/developer/tavonel-mcp.mjs";
export const CHANNEL_FILE = "/developer/channel.json";
export const SOURCE_AGENT_FILE = "/developer/tavonel-source-agent.py";
export const SOURCE_AGENT_RUNBOOK = "/developer/source-agent-operations.md";

export const HERO = {
  primary: { href: MCP_DOCS_HREF, label: "Open the MCP steps" },
  secondary: { href: to("developers"), label: "Build on the API" },
} as const;

/** The words of the connection drawing under the hero; each one restates a sentence further down the page. */
export const DIAGRAM = {
  label: "How sources reach an active World and how a client reads it",
  connectors: "Read-only connectors",
  agent: "Customer-run agent",
  steps: [
    ["Import", "You start each import"],
    ["Compile", "You start the compile"],
  ],
  candidate: "Candidate",
  approval: "person activates",
  active: "Active World",
  direction: "read-only",
  clients: "Your AI client",
} as const;

/*
  WO-REL-4. The remote row and the by-URL column exist only while the remote endpoint is switched on
  (lib/remote-mcp.ts). Switched off, the page names the local server alone: it describes what a
  client can connect to here, and a URL or a sign-in method that answers 404 is neither.
*/
export const TRANSPORTS = {
  eyebrow: "Connection options",
  title: "How your client connects.",
  table: "The ways a client connects and the state of each",
  columns: ["Transport", "Where it runs", "Sign-in", "State"],
  local: ["Local server (stdio)", `A process your client launches on your machine: npx -y ${MCP_PACKAGE_SPEC} from npm, or the downloaded tavonel-mcp.mjs`, "An API key in the server's env block", "Available"],
  remote: ["Remote endpoint (HTTP)", "A URL your client connects to: the read endpoint, and a separate workflow connector for owners and admins where it is turned on", "OAuth with PKCE, or for the read endpoint an API key that holds only the read scopes", "Available"],
} as const;

export const CLIENTS = {
  eyebrow: "Client by client",
  title: "Where each client reads its setup.",
  lead: "The steps follow each client's own documentation. The MCP page carries the full procedure.",
  table: "Setup location for each client",
  columns: ["Client", "Local server"],
  urlColumn: "By URL",
  rows: [
    ["Claude Desktop", "claude_desktop_config.json, read when the app starts", "Settings, Connectors, Add custom connector, then sign in"],
    ["ChatGPT", "Remote URL only", "Plugins, the plus button, Add custom MCP server, then sign in with OAuth"],
    ["Claude Code", ".mcp.json at the root of the project you open", "claude mcp add with the http transport, then /mcp to sign in"],
    ["Cursor", "The same config object, under the client's own path", ".cursor/mcp.json with the URL, then sign in with OAuth. Or send a key made with Use MCP read-only scopes in the Authorization header"],
    ["Codex", "~/.codex/config.toml in your home folder", "The URL in config.toml, then codex mcp login tavonel"],
    ["Another MCP client", "The same config object, under the client's own path", "A custom remote server with OAuth as its authentication"],
  ],
} as const;

export const STEPS = {
  eyebrow: "Local server",
  title: "From install to first read, step by step.",
  items: [
    { title: "Get the server", text: `Your client starts it from npm with npx -y ${MCP_PACKAGE_SPEC}. To read the file before it runs, download tavonel-mcp.mjs and check it against the published sha256 checksum.` },
    { title: "Create a read key", text: "Open Developers in the workspace and choose Use MCP read-only scopes before you create an API key; the server reads with this key. This needs a paid plan or the free evaluation, which holds one read-only key." },
    { title: "Register it", text: "Copy the block for your client from the setup tabs and put your key in place of the placeholder. Put the key in the env block of the config file, which keeps it out of your computer’s process list." },
    { title: "Check it", text: "With TAVONEL_API_KEY set in your shell, run the check command. It checks the key, the file version and one real read, and names which of the three failed. Restart the client afterwards, because it reads its config at launch." },
    { title: "Read a World", text: "List the tools the client now offers and read an active World with them. Every result carries its source version and the location inside it." },
  ],
  files: { server: "Download the server", channel: "Version and checksum file", workspace: "Open your workspace to create a key" },
  check: "Command that checks the setup",
  checkLanguage: "BASH",
} as const;

/* The rule files themselves are in lib/connect/world-rules.ts. */
export const WORLD_RULES = {
  anchor: "world-rules",
  eyebrow: "Always-on World Rules",
  title: "Have your assistant check your World first.",
  lead: "Connecting gives your assistant the tools. A short rule file on your side tells it to read your World before it answers from what it already knows, and to pass an abstention on as it stands.",
  note: "The rules ask for a last line that names the World and page, so you can see whether your World was read.",
  tabs: "Client for the World Rules",
} as const;

export const TOOLS = {
  eyebrow: "Read-only tools",
  title: "The tools every transport serves.",
  remoteTitle: "The read-only tools, local and remote.",
  lead: "The server offers tools that read, and it refuses to start if a tool that writes is added. A World becomes the one a client reads when a person activates it in the browser.",
} as const;

/* Printed only while the remote endpoint is open: the reads the remote connector adds to the ones above. */
export const REMOTE_TOOLS_TITLE = "More on the remote connector";

export const SOURCES = {
  eyebrow: "Source systems",
  title: "Bring sources in.",
  lead: "A connector reads your files and writes nothing back. You start each import, and nothing compiles until you start the compile. Connection health, whether configured, expired or unreachable, is reported in your workspace, where you can act on it. Source connections come with a paid plan.",
  gate: "Connecting your own sources is arranged with us.",
  request: "Discuss your sources",
  explore: "Open the public Compiled World",
  legend: [
    ["Read-only", "You grant read-only access. We run the import and write nothing back."],
    ["Customer-run", "You run the import agent inside your network, and the storage credential stays there."],
  ],
  details: "Security and sync details",
  scopes: "Scopes requested",
  writes: "Writes back",
  writesValue: "None. Discovery and download only.",
  deletion: "Deletion",
  cursor: "How changes are tracked",
  agentTitle: "Operating the agent",
  agentTable: "How the source agent is installed, run and updated",
  agentColumns: ["Topic", "Answer"],
  agentRunbook: "The full runbook, with the error-message table",
  agentDownload: "Download the source agent",
} as const;

export const BRIDGE = {
  title: "Try one read from start to finish.",
  text: "Follow one read from an MCP client to the source it came from.",
  href: to("journal-mcp"),
  label: "Read the connection guide",
} as const;

export const FINAL = {
  title: "Build your first World.",
  cta: { href: to("studio"), label: "Walk through a sample compile" },
} as const;

/** Every page route the page links to, for the guard test. */
export const CONNECT_DESTINATIONS: readonly Route[] = [
  HERO.primary.href, HERO.secondary.href, WORKSPACE_HREF, EXPLORE_HREF, to("contact"), BRIDGE.href, FINAL.cta.href,
];
