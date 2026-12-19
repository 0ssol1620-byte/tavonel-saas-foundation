import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import type { ExploreProofExchange } from "@/lib/explore-proof-journey";

const { setCopiedPane } = vi.hoisted(() => ({ setCopiedPane: vi.fn() }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useCallback: (callback: unknown) => callback,
    useState: (initial: unknown) => [initial, initial === null ? setCopiedPane : vi.fn()],
  };
});

import McpPacketViewer from "@/components/explore/mcp-packet-viewer";

const exchange = {
  protocolVersion: "2025-03-26",
  tool: "search_world",
  request: '{"request":true}',
  response: '{"response":true}',
} as ExploreProofExchange;

function findButton(node: ReactNode, label: string): ReactElement<{ onClick: () => void }> | undefined {
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const element = node as ReactElement<{ children?: ReactNode; "aria-label"?: string; onClick?: () => void }>;
  if (element.props["aria-label"] === label && element.props.onClick) {
    return element as ReactElement<{ onClick: () => void }>;
  }
  for (const child of Array.isArray(element.props.children) ? element.props.children : [element.props.children]) {
    const match = findButton(child, label);
    if (match) return match;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("MCP packet copy", () => {
  it.each([undefined, {}])("does not claim success when clipboard writeText is unavailable: %s", (clipboard) => {
    vi.stubGlobal("navigator", { clipboard });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    findButton(McpPacketViewer({ exchange }), "Copy search_world request JSON")!.props.onClick();
    expect(setCopiedPane).not.toHaveBeenCalled();
    expect(window.setTimeout).not.toHaveBeenCalled();
  });

  it("does not claim success when clipboard writing rejects", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    findButton(McpPacketViewer({ exchange }), "Copy search_world reply JSON")!.props.onClick();
    await Promise.resolve();
    expect(setCopiedPane).not.toHaveBeenCalled();
    expect(window.setTimeout).not.toHaveBeenCalled();
  });

  it.each([ ["request", exchange.request], ["reply", exchange.response] ])("only reports %s copied after writing its payload", async (label, payload) => {
    let resolveWrite!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { resolveWrite = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    findButton(McpPacketViewer({ exchange }), `Copy search_world ${label} JSON`)!.props.onClick();
    expect(writeText).toHaveBeenCalledWith(payload);
    expect(setCopiedPane).not.toHaveBeenCalled();
    resolveWrite();
    await Promise.resolve();
    expect(setCopiedPane).toHaveBeenCalledWith(label === "reply" ? "response" : "request");
    expect(window.setTimeout).toHaveBeenCalledOnce();
  });
});
