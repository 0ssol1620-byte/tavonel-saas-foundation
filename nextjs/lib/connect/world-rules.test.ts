import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectBody } from "@/components/v34/routes/connect/connect";
import { findDocsSection } from "@/lib/docs-content";
import { MCP_LIVE_EXTENSION_TOOLS, MCP_TOOL_NAMES } from "@/lib/mcp-tools";
import { UI_EVIDENCE_URI } from "@/lib/remote-mcp-ui";
import { WORLD_RULE_HOSTS, worldRuleDownloadHref, worldRuleHosts } from "./world-rules";

const files = WORLD_RULE_HOSTS.flatMap((host) => host.files);
const render = (remoteOpen: boolean) => renderToStaticMarkup(createElement(ConnectBody, { remoteOpen, oauthProviders: [] }));

describe("Always-on World Rules", () => {
  it("covers the four hosts with five files under distinct names", () => {
    expect(WORLD_RULE_HOSTS.map((host) => host.host)).toEqual(["Claude Code", "Cursor", "Claude Desktop", "ChatGPT"]);
    expect(new Set(files.map((file) => file.filename)).size).toBe(5);
    for (const file of files) expect(file.filename).toMatch(/\.(?:md|mdc)$/);
  });

  it.each(files.map((file) => [file.filename, file.body] as const))("%s states every rule", (_name, body) => {
    for (const subject of ["documents", "figures", "policies", "contracts", "research"]) expect(body).toContain(subject);
    for (const word of ["find_worlds", "ask_across_worlds", "ask_world", "list_worlds"]) expect(body).toContain(word);
    for (const word of ["ANSWER_ABSTAINED", "abstained", "missing_evidence", "exactly as returned"]) expect(body).toContain(word);
    expect(body).toContain(UI_EVIDENCE_URI);
    expect(body).toContain("Tavonel: not consulted");
  });

  it("names only tools the server serves", () => {
    const served = new Set([...MCP_TOOL_NAMES, ...MCP_LIVE_EXTENSION_TOOLS.map(([name]) => name)]);
    const notTools = new Set(["world_ids", "missing_evidence", "context_evidence"]);
    for (const file of files) {
      for (const [word] of file.body.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) {
        if (!notTools.has(word)) expect(served.has(word), `${file.filename}: ${word}`).toBe(true);
      }
    }
  });

  it("keeps the ChatGPT text inside the smallest custom instructions box", () => {
    expect(WORLD_RULE_HOSTS.find((host) => host.host === "ChatGPT")!.files[0]!.body.length).toBeLessThanOrEqual(1500);
  });

  it("opens the Cursor rule and the skill with their front matter", () => {
    expect(files.find((file) => file.filename === "tavonel.mdc")!.body).toMatch(/^---\ndescription: .+\nalwaysApply: true\n---\n/);
    expect(files.find((file) => file.filename === "SKILL.md")!.body).toMatch(/^---\nname: tavonel-worlds\ndescription: .+\n---\n/);
  });

  it("downloads exactly the printed text", () => {
    for (const file of files) expect(decodeURIComponent(worldRuleDownloadHref(file.body).split(",")[1]!)).toBe(file.body);
  });

  it("is on /connect with a download and a copy control per file, ChatGPT only while remote is open", () => {
    for (const remoteOpen of [true, false]) {
      const html = render(remoteOpen);
      expect(html).toContain('id="world-rules"');
      for (const file of files) {
        const shown = worldRuleHosts(remoteOpen).some((host) => host.files.includes(file));
        expect(html.includes(`download="${file.filename}"`), file.filename).toBe(shown);
      }
    }
    expect(worldRuleHosts(false).map((host) => host.host)).not.toContain("ChatGPT");
  });

  it("is on /docs/mcp with the same files", () => {
    const blocks = findDocsSection("mcp")!.blocks.flatMap((block) => (block.kind === "code" && block.download ? [block] : []));
    const expected = blocks.length === files.length ? files : worldRuleHosts(false).flatMap((host) => host.files);
    expect(blocks.map((block) => [block.download, block.body])).toEqual(expected.map((file) => [file.filename, file.body]));
  });
});
