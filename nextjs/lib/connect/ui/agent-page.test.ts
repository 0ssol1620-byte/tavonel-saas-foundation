import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectAgentBody, type ConnectAgentPageProps } from "@/components/connect-agent/agent-page";
import { AGENT_COPY } from "@/components/connect-agent/copy";
import { ARTIFACT_KO, CAPABILITY_NOTES_KO } from "@/components/connect-agent/host-copy-ko";
import { bridgeReleaseFromChannel } from "@/lib/connect/bridge-release";
import { buildConnectPageModel, HOST_IDS, TAVONEL_MCP_URL } from "@/lib/connect/host-setup";
import channel from "@/public/developer/channel.json";

const root = resolve(import.meta.dirname, "../../..");
const base: ConnectAgentPageProps = {
  locale: "en",
  remoteOpen: true,
  release: bridgeReleaseFromChannel(channel),
  deviceLoginOpen: false,
  toolCount: { word: "nine", count: 9 },
};
const SHA = `sha256:${"b".repeat(64)}`;
const released = bridgeReleaseFromChannel({ version: "2026.12.1", minimumPython: "3.12", assets: { bridge: { url: "https://tavonel.com/developer/tavonel-bridge.py", sha256: SHA } } });
const render = (props: Partial<ConnectAgentPageProps> = {}) => renderToStaticMarkup(createElement(ConnectAgentBody, { ...base, ...props }));
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("part A: one card per AI app, from the builder", () => {
  const html = render();

  it("has a card for every host, each with the date it was checked", () => {
    for (const host of HOST_IDS) expect(html).toContain(`id="host-${host}"`);
    expect(text(html)).toContain("Checked 2026-11-30");
    expect((html.match(/<h1[ >]/g) ?? []).length).toBe(1);
  });

  it("shows the commands the builder wrote, byte for byte", () => {
    const model = buildConnectPageModel();
    for (const setup of model.hosts) {
      for (const artifact of setup.remote) {
        if (artifact.format === "command" || artifact.format === "json" || artifact.format === "toml") {
          const escaped = artifact.body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
          expect(html.replace(/<[^>]*>/g, ""), artifact.id).toContain(escaped);
        }
      }
    }
    expect(text(html)).toContain("claude mcp add --transport http tavonel " + TAVONEL_MCP_URL);
  });

  it("keeps anything the builder marks unverified out of the first view: closed, tagged, after the verified route", () => {
    const claude = html.slice(html.indexOf('id="host-claude"'), html.indexOf('id="host-claude-code"'));
    const unverifiedAt = claude.indexOf("Not confirmed yet");
    expect(unverifiedAt).toBeGreaterThan(0);
    expect(claude.indexOf("Add TAVONEL to Claude")).toBeLessThan(unverifiedAt);
    expect(claude.indexOf("claude.ai/customize/connectors")).toBeGreaterThan(unverifiedAt);
    expect(claude.slice(unverifiedAt - 200, unverifiedAt)).toContain("<details");
    expect(claude).toContain("Not confirmed");
    // the details block that holds it is not open
    expect(claude.slice(claude.lastIndexOf("<details", unverifiedAt), unverifiedAt)).not.toContain(" open");
  });

  it("quotes each host's own plan statement in the host's language and says when it was read", () => {
    const chatgpt = html.slice(html.indexOf('id="host-chatgpt"'), html.indexOf('id="host-claude"'));
    expect(chatgpt).toContain('<blockquote lang="en"');
    expect(chatgpt).toContain("Custom MCP servers are available to Business and Enterprise/Edu workspaces");
    expect(text(chatgpt)).toContain("read 2026-11-30");
    expect(text(chatgpt)).toContain("cannot start a program on your computer");
    expect(chatgpt).not.toContain("tunnel is available");
  });

  it("makes no claim that one app is better, faster or recommended", () => {
    const primary = JSON.stringify([AGENT_COPY.en, AGENT_COPY.ko]);
    expect(primary).not.toMatch(/\b(best|fastest|faster|better|recommended|leading|most popular|top-rated)\b/i);
    expect(primary).not.toMatch(/우수|최고|가장 빠른|추천/);
  });

  it("keeps the protocol words out of the primary text: they are in the Advanced disclosure only", () => {
    const jargon = /\b(MCP|stdio|OAuth|scopes?|transport|endpoint|token|JSON-RPC)\b/i;
    const { advanced, ...primary } = AGENT_COPY.en;
    expect(JSON.stringify({ ...primary, hostLabel: undefined })).not.toMatch(jargon);
    const koPrimary = { ...AGENT_COPY.ko, advanced: undefined };
    expect(JSON.stringify(koPrimary)).not.toMatch(jargon);
    expect(advanced.what).toMatch(/MCP/);
    const advancedAt = html.indexOf('id="advanced"');
    expect(advancedAt).toBeGreaterThan(html.indexOf('id="bridge"'));
    expect(html.slice(html.indexOf('<h1'), html.indexOf('id="apps"'))).not.toMatch(jargon);
  });

  it("every link is one this site or the host documents, and no secret-shaped value appears", () => {
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
    for (const href of hrefs) expect(href).toMatch(/^(?:\/|#|\?|https:\/\/claude\.ai\/|cursor:\/\/anysphere\.cursor-deeplink\/)/);
    expect(html).not.toMatch(/Bearer |sk-[A-Za-z0-9]|tvk_|tvbrg_|api[_-]?key["':= ]+[A-Za-z0-9]{12}/i);
  });

  it("when the remote connection is off, no card pretends there is something to add", () => {
    const off = render({ remoteOpen: false });
    expect(off).toContain("remote connection is not switched on yet");
    expect(off).not.toContain("claude mcp add");
    expect(off).not.toContain("cursor://");
    // The address of a switched-off endpoint is not printed anywhere (the Advanced block shows it only while the switch is on).
    expect(off).not.toContain("/api/mcp");
    expect(render({ remoteOpen: true })).toContain("/api/mcp");
    for (const host of HOST_IDS) expect(off).toContain(`id="host-${host}"`);
  });
});

describe("part B: the bridge install card tells the truth about what exists", () => {
  it("today the channel lists no bridge, so the page says it is not published and offers no download", () => {
    const html = render();
    const plain = text(html);
    expect(plain).toContain("Not in the download channel yet");
    expect(plain).toContain("Windows only for now");
    expect(plain).toContain("Python 3.12 or newer");
    expect(plain).toContain("The bridge is not signed");
    expect(html).not.toContain("tavonel-bridge.py");
    expect(html).not.toContain("PATH-TO-BRIDGE");
    expect(html).not.toMatch(/<a [^>]*\sdownload[\s>=]/);
    // the call to action degrades to what works today
    expect(html).toContain('href="/workspace"');
    expect(html).toContain('href="/contact"');
    expect(plain).toContain("Upload files in your workspace");
    expect(plain).toContain("It uploads nothing");
  });

  it("the sign-in step does not offer an approval page that is not open", () => {
    const closed = render({ deviceLoginOpen: false });
    expect(closed).not.toContain('href="/connect/device"');
    expect(text(closed)).toContain("Signing a computer in opens after the bridge does");
    const open = render({ deviceLoginOpen: true });
    expect(open).toContain('href="/connect/device"');
  });

  it("once the channel lists the bridge, the page shows the file, its digest, the digest-check route and unsigned", () => {
    const html = render({ release: released });
    const plain = text(html);
    expect(html).toContain('href="https://tavonel.com/developer/tavonel-bridge.py"');
    expect(plain).toContain(SHA);
    expect(plain).toContain("In the download channel, version 2026.12.1");
    expect(html).toContain('href="/developer/README.md"');
    expect(plain).toContain("The bridge is not signed");
    expect(plain).toContain("PATH-TO-BRIDGE");
    // the launch lines carry the isolated-mode flag
    expect(plain).toContain("claude mcp add --transport stdio tavonel-bridge -- python -I PATH-TO-BRIDGE");
    expect(plain).toContain("codex mcp add tavonel-bridge -- python -I PATH-TO-BRIDGE");
    // ChatGPT cannot run it, and the page says so rather than showing a card for it
    expect(plain).toContain("ChatGPT cannot start it");
  });

  it("the Claude desktop entry is tagged as not confirmed when it appears", () => {
    const html = render({ release: released });
    const at = html.indexOf("Claude desktop app: local server entry");
    expect(at).toBeGreaterThan(0);
    expect(html.slice(at - 300, at)).toContain("Not confirmed");
  });
});

describe("Korean", () => {
  const ko = render({ locale: "ko" });
  const en = render();

  it("is a full Korean page with its own language marked, and a way back to English", () => {
    expect(ko).toContain('<div lang="ko">');
    expect(ko).toContain("이미 쓰고 있는 AI 앱에서 내 World에 질문하세요");
    expect(ko).toContain('href="?lang=en"');
    expect(en).toContain('href="?lang=ko"');
    expect(text(ko)).toContain("2026-11-30 확인");
    expect(text(ko)).toContain("지금은 Windows에서만 쓸 수 있습니다");
    expect(text(ko)).toContain("아직 다운로드 채널에 없음");
    expect(text(ko)).toContain("브리지는 서명되어 있지 않습니다");
  });

  it("carries exactly the same commands, links and addresses as English", () => {
    const code = (html: string) => [...html.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ""));
    expect(code(ko)).toEqual(code(en));
    const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!).filter((h) => !h.startsWith("?lang")).sort();
    expect(hrefs(ko)).toEqual(hrefs(en));
  });

  it("quotes the host's plan statements in English even on the Korean page (a quote is not translated)", () => {
    expect(ko).toContain('<blockquote lang="en"');
  });

  it("covers every label, note and step the builder can produce, with the address where the English step has it", () => {
    const model = buildConnectPageModel({ bridge: { command: "python", args: ["-I", "PATH-TO-BRIDGE"] } });
    for (const setup of model.hosts) {
      for (const artifact of [...setup.remote, ...setup.local.artifacts]) {
        const entry = ARTIFACT_KO[artifact.id];
        expect(entry, artifact.id).toBeDefined();
        if (artifact.note) expect(entry?.note, `${artifact.id} note`).toBeTruthy();
        if (artifact.format === "steps") {
          expect(entry?.steps?.length, artifact.id).toBe(artifact.steps.length);
          artifact.steps.forEach((step, index) => {
            expect(entry!.steps![index]!.includes("{url}"), `${artifact.id} step ${index + 1} address`).toBe(step.includes(TAVONEL_MCP_URL));
          });
        }
        if ((artifact.format === "json" || artifact.format === "toml") && artifact.fileHint && /\s/.test(artifact.fileHint)) expect(entry?.fileHint, `${artifact.id} file hint`).toBeTruthy();
      }
      expect(CAPABILITY_NOTES_KO[setup.host].length, setup.host).toBe(setup.capability.notes.length);
    }
    expect(Object.keys(ARTIFACT_KO).sort()).toEqual(model.hosts.flatMap((h) => [...h.remote, ...h.local.artifacts]).map((a) => a.id).sort());
  });

  it("has the same copy keys in both languages (the type checks it too)", () => {
    const keys = (value: unknown, prefix = ""): string[] =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.entries(value).flatMap(([k, v]) => keys(v, `${prefix}${k}.`))
        : [prefix];
    expect(keys(AGENT_COPY.ko)).toEqual(keys(AGENT_COPY.en));
  });
});

describe("the page route", () => {
  const read = (path: string) => readFileSync(resolve(root, path), "utf8");

  it("is behind the exact-true flag, answers 404 off, and is noindex while behind it", () => {
    const page = read("app/connect/agent/page.tsx");
    expect(page).toContain("connectAgentPageEnabled()");
    expect(page).toMatch(/if \(!connectAgentPageEnabled\(\)\) notFound\(\);/);
    expect(page).toContain("robots: { index: false");
    expect(page).toContain("await connection();");
    const device = read("app/connect/device/page.tsx");
    expect(device).toMatch(/if \(!connectDevicePageEnabled\(\)\) notFound\(\);/);
    expect(device).toContain("robots: { index: false");
  });

  it("is linked from nowhere that a customer or a crawler reads while the flag is off", () => {
    for (const file of ["lib/v34/routes.ts", "app/sitemap.ts", "app/robots.ts", "public/llms.txt", "lib/site-navigation.ts", "components/v34/shell/site-header.tsx", "components/v34/shell/site-footer.tsx", "components/v34/shell/mobile-drawer.tsx", "components/v34/routes/connect/connect.tsx"]) {
      expect(read(file), file).not.toMatch(/connect\/(?:agent|device)/);
    }
  });

  it("uses no lookbehind in anything a browser can load", () => {
    for (const file of ["components/connect-agent/agent-page.tsx", "components/connect-agent/copy-button.tsx", "components/connect/plan-view.tsx", "components/connect/envelope-editor.tsx", "components/connect/format.ts", "lib/connect/envelope.ts", "lib/connect/approval.ts", "lib/connect/consent-locale.ts"]) {
      expect(read(file), file).not.toMatch(/\(\?<[=!]/);
    }
  });
});
