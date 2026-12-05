import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HOST_CAPABILITIES,
  HOST_IDS,
  TAVONEL_MCP_URL,
  TAVONEL_WEB_UPLOADER_URL,
  assertServerUrl,
  buildConnectPageModel,
  buildHostSetup,
  claudeConnectorLink,
  cursorInstallLink,
  primaryRemoteArtifact,
  recommendHost,
  shellQuote,
  tomlKey,
  tomlString,
  type Artifact,
  type BridgeLaunch,
  type HostId,
} from "./host-setup";

const URL = "https://tavonel.com/api/mcp";
// A fixture launch line: the real bridge arguments come with the bridge release.
const bridge: BridgeLaunch = { command: "python", args: ["/Users/pat lee/tavonel/tavonel-bridge.py", "stdio"] };

const allArtifacts = (opts = {}) => {
  const model = buildConnectPageModel(opts);
  return model.hosts.flatMap((h) => [...h.remote, ...h.local.artifacts]);
};
const bodyOf = (a: Artifact) => (a.format === "steps" ? a.steps.join("\n") : a.body);
const byId = (artifacts: readonly Artifact[], id: string) => {
  const found = artifacts.find((a) => a.id === id);
  if (!found || found.format === "steps") throw new Error(`no text artifact ${id}`);
  return found;
};

// The flat shapes this module writes: [table], key = "string" or key = ["a", "b"].
function parseToml(text: string): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  let table = "";
  for (const line of text.split("\n").filter(Boolean)) {
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      table = header[1]!;
      out[table] = {};
      continue;
    }
    const kv = /^(\w+) = (.+)$/.exec(line);
    if (!kv) throw new Error(`unparseable TOML line: ${line}`);
    out[table]![kv[1]!] = JSON.parse(kv[2]!);
  }
  return out;
}

describe("single source of truth", () => {
  it("writes the live endpoint exactly once in the module", () => {
    const source = readFileSync(new globalThis.URL("./host-setup.ts", import.meta.url), "utf8");
    expect(TAVONEL_MCP_URL).toBe(URL);
    expect(source.split(URL).length - 1).toBe(1);
  });

  it("refuses a server URL that is not plain https", () => {
    for (const bad of ["http://tavonel.com/api/mcp", "https://u:p@tavonel.com/api/mcp", "https://tavonel.com/api/mcp?x=1", "https://tavonel.com/api/mcp#f", "nope"]) {
      expect(() => assertServerUrl(bad)).toThrow();
      expect(() => buildHostSetup("cursor", { serverUrl: bad })).toThrow();
    }
  });
});

describe("every artifact is dated, sourced and key-free", () => {
  for (const [label, opts] of [["bridge not released", {}], ["bridge released", { bridge }]] as const) {
    it(`has verifiedOn and https sources (${label})`, () => {
      const artifacts = allArtifacts(opts);
      expect(artifacts.length).toBeGreaterThanOrEqual(10);
      for (const a of artifacts) {
        expect(a.verifiedOn, a.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(a.sources.length, a.id).toBeGreaterThan(0);
        for (const s of a.sources) {
          expect(s.url, a.id).toMatch(/^https:\/\//);
          expect(s.readOn, a.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }
        expect(["verified", "unverified"]).toContain(a.verification);
      }
      for (const cap of Object.values(HOST_CAPABILITIES)) {
        expect(cap.verifiedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(cap.sources.length).toBeGreaterThan(0);
      }
    });

    it(`carries no key, token or header (${label})`, () => {
      const text = JSON.stringify(allArtifacts(opts));
      expect(text).not.toMatch(/tvnl_|Bearer|Authorization|api[_-]?key|TOKEN|secret|sk-[A-Za-z0-9]/i);
    });
  }
});

describe("Cursor", () => {
  it("matches the golden vector built from the documented example", () => {
    // The Cursor page's own example: server entry {command,args}, base64 of compact JSON, name separate.
    const link = cursorInstallLink("postgres", { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/mydb"] });
    expect(link).toBe(
      "cursor://anysphere.cursor-deeplink/mcp/install?name=postgres&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBtb2RlbGNvbnRleHRwcm90b2NvbC9zZXJ2ZXItcG9zdGdyZXMiLCJwb3N0Z3Jlc3FsOi8vbG9jYWxob3N0L215ZGIiXX0=",
    );
  });

  it("round-trips the remote and bridge configs through base64", () => {
    const decode = (link: string) => {
      const u = new globalThis.URL(link);
      expect(u.protocol).toBe("cursor:");
      expect(u.host).toBe("anysphere.cursor-deeplink");
      expect(u.pathname).toBe("/mcp/install");
      return { name: u.searchParams.get("name"), config: JSON.parse(Buffer.from(u.searchParams.get("config")!, "base64").toString("utf8")) };
    };
    const remote = byId(buildHostSetup("cursor").remote, "cursor-link");
    expect(decode(bodyOf(remote))).toEqual({ name: "tavonel", config: { url: URL } });
    expect(bodyOf(remote)).toMatch(/config=[A-Za-z0-9=]+$/);
    const local = byId(buildHostSetup("cursor", { bridge }).local.artifacts, "cursor-bridge-link");
    expect(decode(bodyOf(local))).toEqual({ name: "tavonel-bridge", config: { command: "python", args: bridge.args } });
  });

  it("percent-encodes a plus sign so it cannot be read as a space", () => {
    // "~~>>" encodes to base64 with a plus sign.
    expect(Buffer.from(JSON.stringify({ command: "~~>>" })).toString("base64")).toContain("+");
    const link = cursorInstallLink("x", { command: "~~>>" });
    expect(link).not.toMatch(/config=[^&]*\+/);
    const u = new globalThis.URL(link);
    expect(JSON.parse(Buffer.from(u.searchParams.get("config")!, "base64").toString("utf8"))).toEqual({ command: "~~>>" });
  });

  it("mcp.json parses back", () => {
    const json = JSON.parse(bodyOf(byId(buildHostSetup("cursor").remote, "cursor-json")));
    expect(json).toEqual({ mcpServers: { tavonel: { url: URL } } });
  });
});

describe("Claude", () => {
  it("steps are the primary route; the connector link is unverified and says why", () => {
    const setup = buildHostSetup("claude");
    expect(primaryRemoteArtifact(setup)?.id).toBe("claude-steps");
    const link = byId(setup.remote, "claude-connector-link");
    expect(link.verification).toBe("unverified");
    expect(link.note).toMatch(/search summary/);
    expect(bodyOf(link)).toBe("https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=TAVONEL&connectorUrl=https%3A%2F%2Ftavonel.com%2Fapi%2Fmcp");
    const u = new globalThis.URL(bodyOf(link));
    expect(u.searchParams.get("connectorUrl")).toBe(URL);
    expect(claudeConnectorLink("A & B", URL)).toContain("connectorName=A%20%26%20B");
  });

  it("states plan prerequisites from the page, with a date", () => {
    const text = buildHostSetup("claude").prerequisites.map((p) => p.text).join(" ");
    expect(text).toMatch(/Free accounts can add one/);
    for (const p of buildHostSetup("claude").prerequisites) expect(p.verifiedOn).toBe("2026-11-30");
  });

  it("Claude Desktop local entry is the documented mcpServers shape, flagged unverified for location", () => {
    const a = byId(buildHostSetup("claude", { bridge }).local.artifacts, "claude-desktop-json");
    expect(JSON.parse(bodyOf(a))).toEqual({ mcpServers: { "tavonel-bridge": { command: "python", args: bridge.args } } });
    expect(a.verification).toBe("unverified");
  });
});

describe("Claude Code", () => {
  it("emits the documented remote commands", () => {
    const remote = buildHostSetup("claude-code").remote;
    expect(bodyOf(byId(remote, "claude-code-add"))).toBe(`claude mcp add --transport http tavonel ${URL}`);
    expect(bodyOf(byId(remote, "claude-code-login"))).toBe("claude mcp login tavonel");
  });

  it("quotes the stdio command so a path with a space stays one argument", () => {
    const body = bodyOf(byId(buildHostSetup("claude-code", { bridge }).local.artifacts, "claude-code-bridge"));
    expect(body).toBe("claude mcp add --transport stdio tavonel-bridge -- python '/Users/pat lee/tavonel/tavonel-bridge.py' stdio");
  });
});

describe("Codex", () => {
  it("emits the add command and a config.toml block that parses back", () => {
    const remote = buildHostSetup("codex").remote;
    expect(bodyOf(byId(remote, "codex-add"))).toBe(`codex mcp add tavonel --url ${URL}`);
    expect(parseToml(bodyOf(byId(remote, "codex-toml")))).toEqual({ "mcp_servers.tavonel": { url: URL } });
  });

  it("stdio block keeps Windows backslashes and spaces intact", () => {
    const win: BridgeLaunch = { command: "py", args: ["C:\\Users\\Pat Lee\\tavonel\\tavonel-bridge.py", "stdio"] };
    const local = buildHostSetup("codex", { bridge: win }).local.artifacts;
    expect(parseToml(bodyOf(byId(local, "codex-bridge-toml")))).toEqual({ "mcp_servers.tavonel-bridge": { command: "py", args: win.args } });
    expect(bodyOf(byId(local, "codex-bridge"))).toBe("codex mcp add tavonel-bridge -- py 'C:\\Users\\Pat Lee\\tavonel\\tavonel-bridge.py' stdio");
  });
});

describe("ChatGPT", () => {
  it("gives numbered steps and states who can add a custom server", () => {
    const setup = buildHostSetup("chatgpt");
    const steps = setup.remote[0]!;
    expect(steps.format).toBe("steps");
    expect(bodyOf(steps)).toContain(URL);
    const prereq = setup.prerequisites.map((p) => p.text).join(" ");
    expect(prereq).toMatch(/Business and Enterprise\/Edu/);
    expect(prereq).toMatch(/Pro accounts .* read and fetch permissions only/);
    expect(prereq).toMatch(/does not say whether Free or Plus/);
  });

  it("has no local-file route: no artifacts, and the manual step names the web uploader", () => {
    for (const opts of [{}, { bridge }]) {
      const local = buildHostSetup("chatgpt", opts).local;
      expect(local.artifacts).toEqual([]);
      expect(local.manualSteps.join(" ")).toContain(TAVONEL_WEB_UPLOADER_URL);
    }
  });
});

describe("local bridge honesty", () => {
  it("emits no registration command before the bridge is released, only manual steps", () => {
    for (const host of HOST_IDS) {
      const local = buildHostSetup(host).local;
      expect(local.bridgeReleased).toBe(false);
      expect(local.artifacts).toEqual([]);
      expect(local.manualSteps.length).toBeGreaterThan(0);
    }
    const model = buildConnectPageModel();
    expect(model.bridgeReleased).toBe(false);
    expect(JSON.stringify(model)).not.toContain("tavonel-bridge");
  });

  it("points at the digest-verified download documented in the developer README once released", () => {
    const readme = readFileSync(new globalThis.URL("../../public/developer/README.md", import.meta.url), "utf8");
    expect(readme).toContain("https://tavonel.com/developer/channel.json");
    expect(readme).toContain("sha256sum --check channel.sha256");
    const local = buildHostSetup("claude-code", { bridge }).local;
    expect(local.manualSteps[0]).toContain("https://tavonel.com/developer/channel.json");
    expect(local.manualSteps[0]).toContain("SHA-256");
  });

  it("registers the bridge on every local-capable host and no other", () => {
    for (const host of HOST_IDS) {
      const local = buildHostSetup(host, { bridge }).local;
      const capable = HOST_CAPABILITIES[host].canRunLocalMcp !== "no";
      expect(local.artifacts.length > 0, host).toBe(capable);
    }
  });

  it("refuses an argument that cannot be quoted safely", () => {
    expect(() => shellQuote("it's")).toThrow();
    expect(() => shellQuote("a\nb")).toThrow();
    expect(shellQuote("plain-1.2/x")).toBe("plain-1.2/x");
    expect(shellQuote("a b")).toBe("'a b'");
  });
});

describe("capability table", () => {
  it("matches the design research for each host", () => {
    const row = (h: HostId) => {
      const c = HOST_CAPABILITIES[h];
      return [c.canRunLocalMcp, c.canUseRemoteMcp, c.canReadLocalFiles, c.canAskConfirmation];
    };
    expect(row("chatgpt")).toEqual(["no", "yes", "no", "unknown"]);
    expect(row("claude")).toEqual(["desktop_app_only", "yes", "desktop_app_only", "unknown"]);
    expect(row("claude-code")).toEqual(["yes", "yes", "yes", "yes"]);
    expect(row("codex")).toEqual(["yes", "yes", "yes", "unknown"]);
    expect(row("cursor")).toEqual(["yes", "yes", "yes", "yes"]);
  });

  it("page model lists the five hosts in order with their rows", () => {
    const model = buildConnectPageModel();
    expect(model.hosts.map((h) => h.host)).toEqual(["chatgpt", "claude", "claude-code", "codex", "cursor"]);
    expect(model.capabilityTable.map((c) => c.host)).toEqual(model.hosts.map((h) => h.host));
    expect(model.serverUrl).toBe(URL);
  });
});

describe("recommendHost", () => {
  it("ask: keeps the host the person already uses, ChatGPT included", () => {
    expect(recommendHost("ask", { currentHost: "chatgpt" })).toMatchObject({ askHost: "chatgpt", buildHost: null, useWebUploader: false });
    expect(recommendHost("ask")).toMatchObject({ askHost: "claude", buildHost: null });
  });

  it("build: ChatGPT users are sent to a local-capable host or the web uploader", () => {
    const r = recommendHost("build", { currentHost: "chatgpt" });
    expect(r.buildHost).toBe("claude");
    expect(r.reasons.join(" ")).toContain("cannot start a program on your computer");
    expect(recommendHost("build", { currentHost: "cursor" })).toMatchObject({ askHost: "cursor", buildHost: "cursor", sameHost: true });
  });

  it("both: ChatGPT keeps asking there while files go through another host", () => {
    expect(recommendHost("both", { currentHost: "chatgpt" })).toMatchObject({ askHost: "chatgpt", buildHost: "claude", sameHost: false });
    expect(recommendHost("both", { currentHost: "codex" })).toMatchObject({ askHost: "codex", buildHost: "codex", sameHost: true });
    expect(recommendHost("both")).toMatchObject({ askHost: "claude", buildHost: "claude", sameHost: true });
  });

  it("says the web uploader is the way until the bridge is released", () => {
    expect(recommendHost("build").useWebUploader).toBe(true);
    expect(recommendHost("build", { bridgeReleased: true }).useWebUploader).toBe(false);
    expect(recommendHost("ask").useWebUploader).toBe(false);
  });
});

describe("copy rules", () => {
  it("names no TAVONEL plan or price and makes no defensive disclaimer", () => {
    const text = JSON.stringify(buildConnectPageModel({ bridge }));
    expect(text).not.toMatch(/\$\s?\d|USD|per month|\/mo|Starter|Personal plan|Team plan|Free trial/i);
    expect(text).not.toMatch(/not (customer|production) (results|evidence)|for illustration/i);
  });
});

// --- injection: hostile text must stay inert in every output language ---------------------------------------------------

const HOSTILE = [
  "$(id)", "`id`", "a$(id)b", "${HOME}", "$HOME", "%PATH%", "%COMSPEC%", "$(Get-Date)", "$(Start-Process calc)", "@(1)",
  "a;b", "a&b", "a|b", "a&&b", "a||b", "a>b", "a<b", "a b", "it's", 'say "hi"', "a\nb", "a\rb", "a\tb", "a\0b", "\u007f", "\u0085", "\u2028",
  "\\", "C:\\Users\\x", "'; id; '", "\"; id; \"", "\u2018x\u2019", "\u201cx\u201d", "\uFF1B", "\u037E", "\uFF04\uFF08id\uFF09", "\u202Etxt", "\uD800", "\uDC00x",
  "-rf", "--url=x", "~", "*", "?", "!", "#", "(", ")", "{a,b}", "", " ",
];

// Reads a command line the way bash and PowerShell read single quotes; any character left unquoted must be inert.
function splitInert(line: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error("unterminated quote");
      cur += line.slice(i + 1, end);
      i = end;
      inWord = true;
    } else if (c === " ") {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
    } else if (/[A-Za-z0-9_+=:./-]/.test(c)) {
      cur += c;
      inWord = true;
    } else {
      throw new Error(`unquoted dangerous character ${JSON.stringify(c)} in ${line}`);
    }
  }
  if (inWord) words.push(cur);
  return words;
}

describe("injection: server URL", () => {
  const badUrls = [
    "https://a$(id).example.com", "https://a`id`.example.com", "https://a.example.com;id", "https://a.example.com&x", "https://a.example.com|x",
    "https://a.example.com/$(id)", "https://a.example.com/${HOME}", "https://a.example.com/%PATH%", "https://a.example.com/a'b", 'https://a.example.com/a"b',
    "https://a.example.com/a b", "https://a.example.com/a\nb", "https://a.example.com/a\\b", "https://a.example.com/\u2018x", "https://ex\u0430mple.com/api/mcp",
    "https://example.com\u2024evil.com", "https://example.com:99999999/x", "https://-bad.example.com", "https://a..b", "https://[::1]/x", "https://a.example.com/%0d%0a",
    "https://u@a.example.com", "https://a.example.com/?q=1", "https://a.example.com/#f", "https://a.example.com?", "HTTPS://A.example.com", "https://", "https://a.example.com/\u0000",
  ];
  it.each(badUrls)("refuses %j", (bad) => {
    expect(() => assertServerUrl(bad)).toThrow();
    for (const host of HOST_IDS) expect(() => buildHostSetup(host, { serverUrl: bad })).toThrow();
    expect(() => buildConnectPageModel({ serverUrl: bad })).toThrow();
  });

  it("keeps the default and ordinary hosts working", () => {
    expect(assertServerUrl(TAVONEL_MCP_URL)).toBe(URL);
    expect(assertServerUrl("https://mcp-1.example.co.uk:8443/api/v1_x/mcp")).toBe("https://mcp-1.example.co.uk:8443/api/v1_x/mcp");
    for (const o of [{}, { serverUrl: "https://example.com/mcp" }]) for (const a of allArtifacts(o).filter((x) => x.format === "command")) expect(bodyOf(a)).not.toMatch(/[`$;|<>%"\n\r\0]/);
  });

  it("emits a safe serverUrl into every format: shell, TOML, JSON, deep link, steps", () => {
    const serverUrl = "https://mcp-1.example.com:8443/a/b";
    const remote = buildConnectPageModel({ serverUrl }).hosts.flatMap((h) => h.remote);
    for (const a of remote) {
      if (a.format === "command") expect(splitInert(a.body).length).toBeGreaterThan(2);
      if (a.format === "command" && (a.id === "claude-code-add" || a.id === "codex-add")) expect(splitInert(a.body)).toContain(serverUrl);
      if (a.format === "toml") expect(parseToml(a.body)["mcp_servers.tavonel"]).toEqual({ url: serverUrl });
      if (a.format === "json") expect(JSON.parse(a.body)).toEqual({ mcpServers: { tavonel: { url: serverUrl } } });
      if (a.format === "link" && a.id === "cursor-link") expect(JSON.parse(Buffer.from(new globalThis.URL(a.body).searchParams.get("config")!, "base64").toString("utf8"))).toEqual({ url: serverUrl });
      if (a.format === "link" && a.id === "claude-connector-link") expect(new globalThis.URL(a.body).searchParams.get("connectorUrl")).toBe(serverUrl);
      if (a.format === "steps") expect(a.steps.join("\n")).toContain(serverUrl);
    }
  });
});

describe("injection: every builder against hostile strings", () => {
  it.each(HOSTILE)("shellQuote(%j) refuses or round-trips with nothing dangerous unquoted", (h) => {
    let quoted: string;
    try {
      quoted = shellQuote(h);
    } catch {
      return; // refusing is safe
    }
    expect(splitInert(quoted)).toEqual([h]);
  });

  it.each(HOSTILE)("tomlString(%j) refuses or parses back to the same string", (h) => {
    let out: string;
    try {
      out = tomlString(h);
    } catch {
      return;
    }
    expect(out).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(JSON.parse(out)).toBe(h);
    expect(out.slice(1, -1).replace(/\\(?:["\\bfnrt]|u[0-9A-F]{4})/g, "")).not.toMatch(/["\\]/);
  });

  it.each(HOSTILE)("tomlKey(%j) is a bare key or a quoted string", (h) => {
    let key: string;
    try {
      key = tomlKey(h);
    } catch {
      return;
    }
    expect(/^[A-Za-z0-9_-]+$/.test(key) || (key.startsWith('"') && JSON.parse(key) === h)).toBe(true);
  });

  it.each(HOSTILE)("deep links carry %j only percent-encoded or base64", (h) => {
    let cursor: string;
    try {
      cursor = cursorInstallLink(h, { command: h, args: [h] });
    } catch {
      expect(() => claudeConnectorLink(h, h)).toThrow(); // an unpaired surrogate cannot be percent-encoded: refused, not guessed
      return;
    }
    expect(cursor.split("?")[1]).toMatch(/^name=[A-Za-z0-9%._~-]*&config=[A-Za-z0-9%=/]*$/);
    expect(decodeURIComponent(/name=([^&]*)/.exec(cursor)![1]!)).toBe(h);
    const claude = claudeConnectorLink(h, h);
    expect(claude.split("?")[1]).toMatch(/^modal=add-custom-connector&connectorName=[A-Za-z0-9%._~-]*&connectorUrl=[A-Za-z0-9%._~-]*$/);
  });

  it.each(HOSTILE)("a bridge launch with %j either builds inert text everywhere or is refused", (h) => {
    const launch: BridgeLaunch = { command: "python", args: [h, "stdio"] };
    let model;
    try {
      model = buildConnectPageModel({ bridge: launch });
    } catch {
      return;
    }
    for (const a of model.hosts.flatMap((s) => s.local.artifacts)) {
      if (a.format === "command") {
        const head = a.body.startsWith("claude") ? ["claude", "mcp", "add", "--transport", "stdio"] : ["codex", "mcp", "add"];
        expect(splitInert(a.body)).toEqual([...head, "tavonel-bridge", "--", "python", h, "stdio"]);
      }
      if (a.format === "toml") expect(parseToml(a.body)["mcp_servers.tavonel-bridge"]).toEqual({ command: "python", args: launch.args });
      if (a.format === "json") expect(JSON.parse(a.body).mcpServers["tavonel-bridge"].args).toEqual(launch.args);
    }
  });

  it("a hostile command or argument never leaves an unquoted metacharacter in any command", () => {
    for (const h of HOSTILE) {
      for (const launch of [{ command: h, args: ["stdio"] }, { command: "python", args: ["x", h] }]) {
        let model;
        try {
          model = buildConnectPageModel({ bridge: launch });
        } catch {
          continue;
        }
        for (const a of model.hosts.flatMap((s) => [...s.remote, ...s.local.artifacts])) {
          if (a.format === "command") expect(() => splitInert(a.body), `${a.id} ${JSON.stringify(h)}`).not.toThrow();
        }
      }
    }
  });
});
