"use client";

/*
  Structured MCP packet viewer for Guided Proof Journey Step 04.

  Replaces raw monochrome <pre> boxes with a dark-glass protocol viewer (JSON-RPC 2.0 / tools/call /
  search_world / isError: false), copy-to-clipboard with polite status announcement, responsive
  Request/Reply tabs on narrow screens, and lightweight pure-TS JSON token highlighting — while
  keeping the RECORDED RESPONSE badge and This is / This is not honesty boundary intact.
*/

import { useCallback, useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import { Check, Copy } from "lucide-react";
import type { SiteLink } from "@/lib/site-navigation";
import styles from "./proof-journey.module.css";
import { EXPLORE_PROOF_COPY, type ExploreProofExchange } from "@/lib/explore-proof-journey";

export type JsonTokenKind = "key" | "string" | "number" | "boolean" | "null" | "plain";
export type JsonToken = { kind: JsonTokenKind; text: string };

const JSON_TOKEN_RE = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

/** Pure-TS JSON tokenizer preserving every character verbatim for safe syntax highlighting. */
export function tokenizeJson(source: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  let cursor = 0;

  for (const match of source.matchAll(JSON_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      tokens.push({ kind: "plain", text: source.slice(cursor, start) });
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: match[2] !== undefined ? "key" : "string", text: match[1] });
      if (match[2]) tokens.push({ kind: "plain", text: match[2] });
    } else if (match[3] !== undefined) {
      tokens.push({ kind: "boolean", text: match[3] });
    } else if (match[4] !== undefined) {
      tokens.push({ kind: "null", text: match[4] });
    } else if (match[5] !== undefined) {
      tokens.push({ kind: "number", text: match[5] });
    }
    cursor = start + match[0].length;
  }

  if (cursor < source.length) {
    tokens.push({ kind: "plain", text: source.slice(cursor) });
  }
  return tokens;
}

function HighlightedJson({ source }: { source: string }) {
  const tokens = tokenizeJson(source);
  return (
    <>
      {tokens.map((token, index) =>
        token.kind === "plain" ? (
          <span key={index}>{token.text}</span>
        ) : (
          <span key={index} className={styles[`tok_${token.kind}`]} data-json-token={token.kind}>
            {token.text}
          </span>
        ),
      )}
    </>
  );
}

export default function McpPacketViewer({
  exchange,
  access,
  onAccess,
}: {
  exchange: ExploreProofExchange;
  /** The site's access action; the next steps are drawn under the packet when it is given. */
  access?: SiteLink;
  onAccess?: () => void;
}) {
  const [activeTab, setActiveTab] = useState<"request" | "response">("request");
  const [copiedPane, setCopiedPane] = useState<"request" | "response" | null>(null);

  const copyPayload = useCallback(async (pane: "request" | "response", text: string) => {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(text);
      setCopiedPane(pane);
      window.setTimeout(() => {
        setCopiedPane((current) => (current === pane ? null : current));
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts; fail silently without breaking the viewer.
    }
  }, []);

  return (
    <section
      className={styles.exchange}
      id="proof-journey-exchange"
      aria-labelledby="proof-journey-exchange-heading"
      data-proof-exchange="recorded"
      data-mcp-packet-viewer="1"
    >
      <header className={styles.exchangeHead}>
        <div className={styles.packetBar} aria-label="Recorded MCP packet metadata">
          <p className={styles.badge}>{EXPLORE_PROOF_COPY.recordedBadge}</p>
          <ul className={styles.packetMeta}>
            <li>MCP {exchange.protocolVersion}</li>
            <li>tools/call</li>
            <li>{exchange.tool}</li>
            <li data-status="ok">isError: false</li>
          </ul>
        </div>
        <h3 id="proof-journey-exchange-heading">{EXPLORE_PROOF_COPY.exchangeHeading}</h3>
        <p>{EXPLORE_PROOF_COPY.exchangeRecordedNote}</p>
      </header>

      <p className={styles.exchangeIntro}>{EXPLORE_PROOF_COPY.exchangeIntro}</p>

      <div className={styles.packetTabs} role="group" aria-label="MCP packet view">
        <button
          type="button"
          aria-pressed={activeTab === "request"}
          onClick={() => setActiveTab("request")}
        >
          Request · tools/call
        </button>
        <button
          type="button"
          aria-pressed={activeTab === "response"}
          onClick={() => setActiveTab("response")}
        >
          Reply · isError false
        </button>
      </div>

      <div className={styles.frames} data-active-tab={activeTab}>
        <figure data-packet-pane="request">
          <figcaption className={styles.frameHead}>
            <span>Request · tools/call</span>
            <button
              type="button"
              className={styles.copyButton}
              onClick={() => void copyPayload("request", exchange.request)}
              aria-label={`Copy ${exchange.tool} request JSON`}
            >
              {copiedPane === "request" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              <span>{copiedPane === "request" ? "Copied" : "Copy"}</span>
            </button>
          </figcaption>
          {/* A scrollable code block is focusable so a keyboard can read it, not only a mouse. */}
          <pre tabIndex={0} aria-label={`The ${exchange.tool} request this page records`}>
            <code>
              <HighlightedJson source={exchange.request} />
            </code>
          </pre>
        </figure>

        <figure data-packet-pane="response">
          <figcaption className={styles.frameHead}>
            <span>Reply · isError false</span>
            <button
              type="button"
              className={styles.copyButton}
              onClick={() => void copyPayload("response", exchange.response)}
              aria-label={`Copy ${exchange.tool} reply JSON`}
            >
              {copiedPane === "response" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              <span>{copiedPane === "response" ? "Copied" : "Copy"}</span>
            </button>
          </figcaption>
          <pre tabIndex={0} aria-label={`The ${exchange.tool} reply this page records`}>
            <code>
              <HighlightedJson source={exchange.response} />
            </code>
          </pre>
        </figure>
      </div>

      <span className={styles.srOnly} aria-live="polite">
        {copiedPane ? `Copied recorded ${copiedPane} JSON to clipboard.` : ""}
      </span>

      <p className={styles.trimNote}>{EXPLORE_PROOF_COPY.exchangeTrimNote}</p>

      <dl className={styles.boundary}>
        <div>
          <dt>{EXPLORE_PROOF_COPY.isHeading}</dt>
          <dd>{EXPLORE_PROOF_COPY.isText}</dd>
        </div>
        <div>
          <dt>{EXPLORE_PROOF_COPY.isNotHeading}</dt>
          <dd>{EXPLORE_PROOF_COPY.isNotText}</dd>
        </div>
      </dl>

      {access ? (
        <div className={styles.packetActions}>
          <Link href={"/connect" as Route}>Connect your AI</Link>
          <Link href={access.href as Route} data-primary="1" onClick={onAccess}>{access.label}</Link>
        </div>
      ) : null}
    </section>
  );
}
