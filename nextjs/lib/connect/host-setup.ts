/**
 * Host setup builders for "Connect your agent" (WO-CN-02).
 *
 * Pure functions: no network, no environment, no secrets. Given the public server URL they produce, per AI host, the exact
 * text a person copies or clicks, plus a capability table and a "which host should I use" decision. A later page consumes
 * `buildConnectPageModel`; nothing here renders.
 *
 * Rules the module holds:
 *  - Remote access is OAuth only. No artifact carries a key, a token or a header value.
 *  - Every artifact names its sources and the date they were read (`verifiedOn`). An artifact whose exact form could not be
 *    read from the host's own documentation is `verification: "unverified"` and is never the host's primary route.
 *  - The local bridge is not published yet. Until a caller passes `bridge`, local-file setup is an honest manual step, not
 *    a command that would fail.
 *  - No TAVONEL plan names or prices. Host plan statements are the host's own, quoted from its page.
 */

/** The one place the live remote MCP endpoint is written down. */
export const TAVONEL_MCP_URL = "https://tavonel.com/api/mcp";
export const TAVONEL_SERVER_NAME = "tavonel";
export const TAVONEL_DISPLAY_NAME = "TAVONEL";
/** Where a person adds files today, with no bridge. */
export const TAVONEL_WEB_UPLOADER_URL = "https://tavonel.com/workspace";
/** Stdio entry name for the local bridge, kept apart from the remote entry so both can be registered. */
export const TAVONEL_BRIDGE_SERVER_NAME = "tavonel-bridge";

export type HostId = "chatgpt" | "claude" | "claude-code" | "codex" | "cursor";
export const HOST_IDS: readonly HostId[] = ["chatgpt", "claude", "claude-code", "codex", "cursor"];

export const HOST_LABELS: Readonly<Record<HostId, string>> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
};

export interface SourceRef {
  readonly url: string;
  /** ISO date (YYYY-MM-DD) on which this page was read for this module. */
  readonly readOn: string;
}

export type Verification = "verified" | "unverified";

interface ArtifactBase {
  readonly id: string;
  readonly label: string;
  readonly host: HostId;
  /** What the artifact sets up. */
  readonly purpose: "remote" | "local";
  readonly verification: Verification;
  /** ISO date the artifact's form was last checked against the sources. Required: a test fails without it. */
  readonly verifiedOn: string;
  readonly sources: readonly SourceRef[];
  readonly note?: string;
}

export type Artifact =
  | (ArtifactBase & { readonly format: "link"; readonly body: string })
  | (ArtifactBase & { readonly format: "command"; readonly body: string })
  | (ArtifactBase & { readonly format: "json"; readonly body: string; readonly fileHint?: string })
  | (ArtifactBase & { readonly format: "toml"; readonly body: string; readonly fileHint?: string })
  | (ArtifactBase & { readonly format: "steps"; readonly steps: readonly string[] });

export type CapabilityValue = "yes" | "no" | "unknown" | "desktop_app_only";

export interface HostCapability {
  readonly host: HostId;
  /** Can the host start a local (stdio) MCP server on the customer's computer? */
  readonly canRunLocalMcp: CapabilityValue;
  /** Can the host use a remote HTTPS MCP server with OAuth? */
  readonly canUseRemoteMcp: CapabilityValue;
  /** Can the host hand the customer's local files to TAVONEL (only possible through a local MCP server)? */
  readonly canReadLocalFiles: CapabilityValue;
  /** Can a tool ask the person a question mid-call (MCP elicitation)? Never the only approval gate. */
  readonly canAskConfirmation: CapabilityValue;
  readonly notes: readonly string[];
  readonly verifiedOn: string;
  readonly sources: readonly SourceRef[];
}

export interface Prerequisite {
  readonly text: string;
  readonly verifiedOn: string;
  readonly sources: readonly SourceRef[];
}

export interface LocalFilesSetup {
  /** False until the bridge is published in the download channel. */
  readonly bridgeReleased: boolean;
  /** Registration artifacts; empty while the bridge is not released or the host cannot run a local MCP. */
  readonly artifacts: readonly Artifact[];
  /** Plain-English steps the person can take today. Never empty. */
  readonly manualSteps: readonly string[];
}

export interface HostSetup {
  readonly host: HostId;
  readonly label: string;
  readonly capability: HostCapability;
  readonly prerequisites: readonly Prerequisite[];
  /** Read access to the person's World: the same endpoint and one OAuth sign-in on every host. */
  readonly remote: readonly Artifact[];
  readonly local: LocalFilesSetup;
}

export interface BridgeLaunch {
  /** Executable the host starts, e.g. "python". */
  readonly command: string;
  /** Arguments, including the absolute path of the downloaded bridge file. */
  readonly args: readonly string[];
}

export interface HostSetupOptions {
  /** Defaults to {@link TAVONEL_MCP_URL}. Must be a plain https URL: ASCII host, optional port, no credentials, query or fragment (see {@link assertServerUrl}). */
  readonly serverUrl?: string;
  /** Pass only once the bridge is published in the channel; its absence means "not released". */
  readonly bridge?: BridgeLaunch;
}

// --- sources (all read on 2026-11-30) ---------------------------------------------------------------------------------

const READ_ON = "2026-11-30";
const src = (url: string): SourceRef => ({ url, readOn: READ_ON });

const SRC = {
  cursorInstall: src("https://cursor.com/docs/context/mcp/install-links"),
  cursorMcp: src("https://cursor.com/docs/context/mcp"),
  claudeCodeMcp: src("https://code.claude.com/docs/en/mcp"),
  claudeConnectors: src("https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp"),
  claudeMcpb: src("https://claude.com/docs/connectors/building/mcpb.md"),
  claudeLocalDesktop: src("https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop"),
  chatgptHelp: src("https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt"),
  chatgptTunnel: src("https://developers.openai.com/api/docs/guides/secure-mcp-tunnels"),
  codexMcp: src("https://learn.chatgpt.com/docs/extend/mcp?surface=cli"),
} as const;

// --- small helpers ----------------------------------------------------------------------------------------------------

// Conservative on purpose: lowercase https, dotted ASCII host, optional port, a path of unreserved characters only. No userinfo,
// query, fragment, whitespace, control or non-ASCII character can pass, so the URL is inert in every output language below.
const SERVER_URL_RE = /^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~-]*)*$/;

export function assertServerUrl(url: string): string {
  const message = "serverUrl must be a plain https URL: letters, digits, hyphens and dots in the host, an optional port, no credentials, query or fragment";
  if (!SERVER_URL_RE.test(url)) throw new Error(message);
  let href: string;
  try {
    href = new URL(url).href;
  } catch {
    throw new Error(message);
  }
  if (!SERVER_URL_RE.test(href)) throw new Error(message);
  return href;
}

// No lookbehind (a SyntaxError on Safari before 16.4): drop the well-formed pairs, then any surrogate left is unpaired.
const UNPAIRED_SURROGATE = { test: (value: string) => /[\uD800-\uDFFF]/.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")) };
// Controls and line separators, the quote lookalikes PowerShell reads as quotes (U+2018-201F), and the two characters cmd expands or toggles on.
const UNQUOTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u2018-\u201f'"%]/;

/**
 * Quote one argument for a command line a person pastes into bash, zsh or PowerShell: plain when every character is
 * inert, else single-quoted (nothing expands inside single quotes in either). An argument that cannot be quoted without
 * ambiguity is refused rather than guessed at.
 */
export function shellQuote(arg: string): string {
  if (arg === "" || UNQUOTABLE.test(arg) || UNPAIRED_SURROGATE.test(arg)) throw new Error("argument cannot be quoted safely");
  return /^[A-Za-z0-9_+=:./-]+$/.test(arg) ? arg : `'${arg}'`;
}

const shellLine = (words: readonly string[]) => words.map(shellQuote).join(" ");

/** Percent-encode everything but unreserved characters (encodeURIComponent leaves `!'()*` alone). */
const urlEncode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Base64 of the compact JSON, as the Cursor page describes; `+` is percent-encoded so a query parser cannot read it as a space. */
export function cursorInstallLink(name: string, serverConfig: Record<string, unknown>): string {
  const b64 = Buffer.from(JSON.stringify(serverConfig), "utf8").toString("base64").replaceAll("+", "%2B");
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${urlEncode(name)}&config=${b64}`;
}

export function claudeConnectorLink(displayName: string, serverUrl: string): string {
  return `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${urlEncode(displayName)}&connectorUrl=${urlEncode(serverUrl)}`;
}

const mcpServersJson = (name: string, entry: Record<string, unknown>) => JSON.stringify({ mcpServers: { [name]: entry } }, null, 2);

const TOML_ESCAPES: Readonly<Record<string, string>> = { "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" };
/** TOML basic string: escapes backslash, quote, every control character and DEL (JSON.stringify leaves DEL, which TOML forbids). */
export function tomlString(value: string): string {
  if (UNPAIRED_SURROGATE.test(value)) throw new Error("string cannot be written as TOML");
  const body = value.replace(/[\u0000-\u001f\u007f"\\]/g, (c) => TOML_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
  return `"${body}"`;
}
/** A TOML key: bare when it is only letters, digits, `_` and `-`, else a quoted key. */
export const tomlKey = (key: string) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key));
const tomlStdio = (name: string, bridge: BridgeLaunch) =>
  `[mcp_servers.${tomlKey(name)}]\ncommand = ${tomlString(bridge.command)}\nargs = [${bridge.args.map(tomlString).join(", ")}]\n`;

// --- capabilities -----------------------------------------------------------------------------------------------------

export const HOST_CAPABILITIES: Readonly<Record<HostId, HostCapability>> = {
  chatgpt: {
    host: "chatgpt",
    canRunLocalMcp: "no",
    canUseRemoteMcp: "yes",
    canReadLocalFiles: "no",
    canAskConfirmation: "unknown",
    notes: [
      "ChatGPT connects to remote MCP servers only. A server on your own computer needs a tunnel, which TAVONEL does not use.",
      "ChatGPT may ask before an action that writes or changes data, based on its own permissions; whether a tool can ask a question inside a call is not documented.",
    ],
    verifiedOn: READ_ON,
    sources: [SRC.chatgptHelp, SRC.chatgptTunnel],
  },
  claude: {
    host: "claude",
    canRunLocalMcp: "desktop_app_only",
    canUseRemoteMcp: "yes",
    canReadLocalFiles: "desktop_app_only",
    canAskConfirmation: "unknown",
    notes: [
      "Remote connectors work in claude.ai, the desktop app and the mobile app.",
      "A local MCP server runs only in the Claude desktop app, not in a browser tab or on a phone.",
    ],
    verifiedOn: READ_ON,
    sources: [SRC.claudeConnectors, SRC.claudeMcpb],
  },
  "claude-code": {
    host: "claude-code",
    canRunLocalMcp: "yes",
    canUseRemoteMcp: "yes",
    canReadLocalFiles: "yes",
    canAskConfirmation: "yes",
    notes: ["Runs in a terminal. Large tool results are saved to a file instead of being pasted into the chat."],
    verifiedOn: READ_ON,
    sources: [SRC.claudeCodeMcp],
  },
  codex: {
    host: "codex",
    canRunLocalMcp: "yes",
    canUseRemoteMcp: "yes",
    canReadLocalFiles: "yes",
    canAskConfirmation: "unknown",
    notes: ["Servers start within 10 seconds and each tool call is cut off after 60 seconds unless the config raises those limits."],
    verifiedOn: READ_ON,
    sources: [SRC.codexMcp],
  },
  cursor: {
    host: "cursor",
    canRunLocalMcp: "yes",
    canUseRemoteMcp: "yes",
    canReadLocalFiles: "yes",
    canAskConfirmation: "yes",
    notes: ["Cloud agents do not read your local mcp.json."],
    verifiedOn: READ_ON,
    sources: [SRC.cursorMcp],
  },
};

const PREREQUISITES: Readonly<Record<HostId, readonly Prerequisite[]>> = {
  chatgpt: [
    {
      text: "Custom MCP servers are available to Business and Enterprise/Edu workspaces on ChatGPT on the web. In a Business workspace only admins and owners create them; in Enterprise/Edu admins and owners do, and can delegate with roles.",
      verifiedOn: READ_ON,
      sources: [SRC.chatgptHelp],
    },
    {
      text: "Pro accounts can connect custom MCP servers with read and fetch permissions only. The page does not say whether Free or Plus accounts can add one.",
      verifiedOn: READ_ON,
      sources: [SRC.chatgptHelp],
    },
  ],
  claude: [
    {
      text: "Custom connectors are available on the Free, Pro, Max, Ultra, Team and Enterprise plans. Free accounts can add one. On Team only Owners add connectors; on Enterprise people with a role that includes Manage access to Libraries can too, and members then click Connect.",
      verifiedOn: READ_ON,
      sources: [SRC.claudeConnectors],
    },
    {
      text: "Claude reaches the server from Anthropic's cloud, so the server must be public on HTTPS port 443.",
      verifiedOn: READ_ON,
      sources: [SRC.claudeConnectors],
    },
  ],
  "claude-code": [],
  codex: [],
  cursor: [],
};

// --- remote artifacts ---------------------------------------------------------------------------------------------------

function remoteArtifacts(host: HostId, serverUrl: string): Artifact[] {
  const base = { host, purpose: "remote" as const, verifiedOn: READ_ON };
  const name = TAVONEL_SERVER_NAME;
  switch (host) {
    case "chatgpt":
      return [
        {
          ...base,
          id: "chatgpt-steps",
          format: "steps",
          label: "Add TAVONEL to ChatGPT",
          verification: "verified",
          sources: [SRC.chatgptHelp],
          steps: [
            "In ChatGPT on the web, open Plugins.",
            "Select the plus button, then Add custom MCP server.",
            `Enter the name ${TAVONEL_DISPLAY_NAME}, then under Connection enter ${serverUrl}`,
            "Set authentication to OAuth.",
            "Read the risk warning, check \"I understand and want to continue\", then select Create as a plugin.",
            "Review the tools ChatGPT lists, then sign in to TAVONEL when asked.",
          ],
        },
      ];
    case "claude":
      return [
        {
          ...base,
          id: "claude-steps",
          format: "steps",
          label: "Add TAVONEL to Claude",
          verification: "verified",
          sources: [SRC.claudeConnectors],
          steps: [
            "In Claude, go to Customize, then Connectors.",
            "Select + Add, then Add custom connector.",
            `Enter the name ${TAVONEL_DISPLAY_NAME} and the server URL ${serverUrl}, then Continue.`,
            "Keep the detected sign-in settings and select Add.",
            "Select Connect and sign in to TAVONEL.",
            "In a chat, use the + button, then Connectors, to switch TAVONEL on.",
          ],
        },
        {
          ...base,
          id: "claude-connector-link",
          format: "link",
          label: "Open Claude's add-connector form",
          // ponytail: link shape came from a search summary; the support page read on 2026-11-30 does not mention it. Promote to verified once a person opens it.
          verification: "unverified",
          sources: [SRC.claudeConnectors],
          note: "Seen in a search summary only; the Claude page that was read does not document this link. Use the steps above until someone opens it and confirms the form is pre-filled.",
          body: claudeConnectorLink(TAVONEL_DISPLAY_NAME, serverUrl),
        },
      ];
    case "claude-code":
      return [
        {
          ...base,
          id: "claude-code-add",
          format: "command",
          label: "Add TAVONEL to Claude Code",
          verification: "verified",
          sources: [SRC.claudeCodeMcp],
          body: shellLine(["claude", "mcp", "add", "--transport", "http", name, serverUrl]),
        },
        {
          ...base,
          id: "claude-code-login",
          format: "command",
          label: "Sign in",
          verification: "verified",
          sources: [SRC.claudeCodeMcp],
          note: "Opens your browser. On a machine without one, add --no-browser to print the address instead. Inside Claude Code, /mcp does the same.",
          body: shellLine(["claude", "mcp", "login", name]),
        },
      ];
    case "codex":
      return [
        {
          ...base,
          id: "codex-add",
          format: "command",
          label: "Add TAVONEL to Codex",
          verification: "verified",
          sources: [SRC.codexMcp],
          note: "The Codex page shows --url with another option in its example; the flag itself is documented.",
          body: shellLine(["codex", "mcp", "add", name, "--url", serverUrl]),
        },
        {
          ...base,
          id: "codex-login",
          format: "command",
          label: "Sign in",
          verification: "verified",
          sources: [SRC.codexMcp],
          note: "On a machine without a browser, add --no-browser.",
          body: shellLine(["codex", "mcp", "login", name]),
        },
        {
          ...base,
          id: "codex-toml",
          format: "toml",
          label: "Or add it to the Codex config file",
          verification: "verified",
          sources: [SRC.codexMcp],
          fileHint: "~/.codex/config.toml",
          body: `[mcp_servers.${tomlKey(name)}]\nurl = ${tomlString(serverUrl)}\n`,
        },
      ];
    case "cursor":
      return [
        {
          ...base,
          id: "cursor-link",
          format: "link",
          label: "Add TAVONEL to Cursor",
          verification: "verified",
          sources: [SRC.cursorInstall],
          note: "Opens Cursor and asks you to confirm before anything is added.",
          body: cursorInstallLink(name, { url: serverUrl }),
        },
        {
          ...base,
          id: "cursor-json",
          format: "json",
          label: "Or add it to mcp.json",
          verification: "verified",
          sources: [SRC.cursorMcp],
          fileHint: "~/.cursor/mcp.json, or .cursor/mcp.json for one project",
          body: mcpServersJson(name, { url: serverUrl }),
        },
      ];
  }
}

// --- local bridge artifacts ---------------------------------------------------------------------------------------------

const CHANNEL_DOWNLOAD_STEP =
  "Download every file listed at https://tavonel.com/developer/channel.json into one folder and check each file's SHA-256 against that list (the commands are in https://tavonel.com/developer/README.md). Delete any file that does not match.";

function localSetup(host: HostId, bridge: BridgeLaunch | undefined): LocalFilesSetup {
  const capability = HOST_CAPABILITIES[host];
  if (capability.canRunLocalMcp === "no") {
    return {
      bridgeReleased: Boolean(bridge),
      artifacts: [],
      manualSteps: [
        `${HOST_LABELS[host]} cannot start a program on your computer, so it cannot add your files itself. Your World still answers in ${HOST_LABELS[host]}.`,
        `To add files, upload them at ${TAVONEL_WEB_UPLOADER_URL}${bridge ? ", or set up the local bridge once in Claude, Claude Code, Codex or Cursor and use any of them" : ""}.`,
      ],
    };
  }
  if (!bridge) {
    return {
      bridgeReleased: false,
      artifacts: [],
      manualSteps: [
        "The local bridge is not in the download channel yet, so there is nothing to register on this computer.",
        `Until it is, upload files at ${TAVONEL_WEB_UPLOADER_URL}. Your World answers here as soon as it is built.`,
      ],
    };
  }
  const base = { host, purpose: "local" as const, verifiedOn: READ_ON };
  const bridgeName = TAVONEL_BRIDGE_SERVER_NAME;
  const entry = { command: bridge.command, args: [...bridge.args] };
  const manualSteps = [
    CHANNEL_DOWNLOAD_STEP,
    "Register the bridge with the artifact below, then restart the app if it was open.",
  ];
  let artifacts: Artifact[];
  switch (host) {
    case "claude":
      artifacts = [
        {
          ...base,
          id: "claude-desktop-json",
          format: "json",
          label: "Claude desktop app: local server entry",
          // ponytail: the Claude pages read do not give the config file location; shape follows the mcpServers form Claude Code documents as shared with Claude Desktop.
          verification: "unverified",
          sources: [SRC.claudeCodeMcp, SRC.claudeLocalDesktop],
          note: "The Claude pages that were read do not give the config file's location, and a one-click .mcpb install is not available for this bridge yet.",
          body: mcpServersJson(bridgeName, entry),
        },
      ];
      break;
    case "claude-code":
      artifacts = [
        {
          ...base,
          id: "claude-code-bridge",
          format: "command",
          label: "Add the local bridge to Claude Code",
          verification: "verified",
          sources: [SRC.claudeCodeMcp],
          body: shellLine(["claude", "mcp", "add", "--transport", "stdio", bridgeName, "--", bridge.command, ...bridge.args]),
        },
      ];
      break;
    case "codex":
      artifacts = [
        {
          ...base,
          id: "codex-bridge",
          format: "command",
          label: "Add the local bridge to Codex",
          verification: "verified",
          sources: [SRC.codexMcp],
          body: shellLine(["codex", "mcp", "add", bridgeName, "--", bridge.command, ...bridge.args]),
        },
        {
          ...base,
          id: "codex-bridge-toml",
          format: "toml",
          label: "Or add it to the Codex config file",
          verification: "verified",
          sources: [SRC.codexMcp],
          fileHint: "~/.codex/config.toml",
          body: tomlStdio(bridgeName, bridge),
        },
      ];
      break;
    case "cursor":
      artifacts = [
        {
          ...base,
          id: "cursor-bridge-link",
          format: "link",
          label: "Add the local bridge to Cursor",
          verification: "verified",
          sources: [SRC.cursorInstall],
          body: cursorInstallLink(bridgeName, entry),
        },
        {
          ...base,
          id: "cursor-bridge-json",
          format: "json",
          label: "Or add it to mcp.json",
          verification: "verified",
          sources: [SRC.cursorMcp],
          fileHint: "~/.cursor/mcp.json",
          body: mcpServersJson(bridgeName, entry),
        },
      ];
      break;
    default:
      artifacts = [];
  }
  return { bridgeReleased: true, artifacts, manualSteps };
}

// --- public builders --------------------------------------------------------------------------------------------------

export function buildHostSetup(host: HostId, options: HostSetupOptions = {}): HostSetup {
  const serverUrl = assertServerUrl(options.serverUrl ?? TAVONEL_MCP_URL);
  return {
    host,
    label: HOST_LABELS[host],
    capability: HOST_CAPABILITIES[host],
    prerequisites: PREREQUISITES[host],
    remote: remoteArtifacts(host, serverUrl),
    local: localSetup(host, options.bridge),
  };
}

export type ConnectGoal = "ask" | "build" | "both";

export interface HostRecommendation {
  readonly goal: ConnectGoal;
  /** Where the person asks their World; null when the goal is only to build. */
  readonly askHost: HostId | null;
  /** Where the bridge would run; null when the goal is only to ask. */
  readonly buildHost: HostId | null;
  readonly sameHost: boolean;
  /** True when the web uploader is the way to add files today. */
  readonly useWebUploader: boolean;
  readonly reasons: readonly string[];
}

/** Fewest host-side prerequisites first (Claude lets a Free account add one connector; ChatGPT needs a workspace or Pro). */
const ASK_ORDER: readonly HostId[] = ["claude", "claude-code", "cursor", "codex", "chatgpt"];
/** Hosts that can start a local program, in the order a non-developer is most likely to already have them. */
const BUILD_ORDER: readonly HostId[] = ["claude", "cursor", "claude-code", "codex"];
const canBuild = (host: HostId) => HOST_CAPABILITIES[host].canRunLocalMcp !== "no";

export function recommendHost(goal: ConnectGoal, input: { readonly currentHost?: HostId; readonly bridgeReleased?: boolean } = {}): HostRecommendation {
  const { currentHost, bridgeReleased = false } = input;
  const reasons: string[] = [];
  let askHost: HostId | null = null;
  let buildHost: HostId | null = null;

  if (goal === "ask" || goal === "both") {
    askHost = currentHost ?? ASK_ORDER[0]!;
    reasons.push(
      currentHost
        ? `${HOST_LABELS[askHost]} can ask your World through TAVONEL's remote connection.`
        : `${HOST_LABELS[askHost]} has the fewest requirements for adding a remote connection.`,
    );
  }
  if (goal === "build" || goal === "both") {
    if (currentHost && canBuild(currentHost)) {
      buildHost = currentHost;
      if (HOST_CAPABILITIES[currentHost].canRunLocalMcp === "desktop_app_only") reasons.push(`${HOST_LABELS[currentHost]} can add files only from its desktop app.`);
    } else {
      buildHost = BUILD_ORDER[0]!;
      if (currentHost) reasons.push(`${HOST_LABELS[currentHost]} cannot start a program on your computer, so files are added from ${HOST_LABELS[buildHost]} (desktop app) or the web uploader.`);
      else reasons.push(`${HOST_LABELS[buildHost]} (desktop app) can start the local bridge that adds your files.`);
    }
    if (goal === "build") askHost = buildHost;
    if (goal === "both" && !currentHost) askHost = buildHost;
  }
  const useWebUploader = goal !== "ask" && !bridgeReleased;
  if (useWebUploader) reasons.push(`The local bridge is not released yet, so files are added at ${TAVONEL_WEB_UPLOADER_URL} for now.`);
  return { goal, askHost, buildHost, sameHost: askHost !== null && askHost === buildHost, useWebUploader, reasons };
}

export interface ConnectPageModel {
  readonly serverUrl: string;
  readonly bridgeReleased: boolean;
  readonly webUploaderUrl: string;
  readonly hosts: readonly HostSetup[];
  readonly capabilityTable: readonly HostCapability[];
}

/** Everything the "Connect your agent" page needs, in display order (recommend with {@link recommendHost}). */
export function buildConnectPageModel(options: HostSetupOptions = {}): ConnectPageModel {
  const serverUrl = assertServerUrl(options.serverUrl ?? TAVONEL_MCP_URL);
  const hosts = HOST_IDS.map((host) => buildHostSetup(host, { ...options, serverUrl }));
  return {
    serverUrl,
    bridgeReleased: Boolean(options.bridge),
    webUploaderUrl: TAVONEL_WEB_UPLOADER_URL,
    hosts,
    capabilityTable: hosts.map((h) => h.capability),
  };
}

/** The route to show first for a host: its first verified remote artifact. Unverified artifacts are never primary. */
export function primaryRemoteArtifact(setup: HostSetup): Artifact | undefined {
  return setup.remote.find((a) => a.verification === "verified");
}
