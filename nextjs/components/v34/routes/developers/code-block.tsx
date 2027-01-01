import { Fragment } from "react";
import { codeTokens } from "@/components/docs/code-tokens";
import { DocsCopyButton } from "@/components/docs-copy-button";
import s from "./code-block.module.css";
import { worldRuleDownloadHref } from "@/lib/connect/world-rules";

/**
 * One code sample on its own dark surface. The block scrolls inside a named, keyboard-focusable
 * region, so a long line never widens the page. Comments and string literals are set apart by
 * `codeTokens`, which keeps every character of the input.
 */
export function CodeBlock({ label, language, body, download }: { label: string; language: string; body: string; download?: string }) {
  /* A Markdown file is prose: its # lines are headings, not comments, so it is not tokenized. */
  const tokens = language === "MARKDOWN" || language === "MDC" ? [{ kind: "plain", text: body }] : codeTokens(body);
  return (
    <figure className={s.block}>
      <figcaption className={s.caption}>
        <span className={s.language}>{language}</span>
        <span className={s.actions}>
          {download ? <a className={s.copy} href={worldRuleDownloadHref(body)} download={download} aria-label={`Download ${download}`}>Download</a> : null}
          <DocsCopyButton value={body} label={`Copy ${language}`} icon={false} classes={{ button: s.copy, label: s.copyLabel, reserve: s.copyReserve, text: s.copyText }} />
        </span>
      </figcaption>
      <div className={s.region} role="region" tabIndex={0} aria-label={label} data-v34-scroll="">
        <pre className={s.pre} data-language={language}>
          {tokens.map((token, index) => (
            token.kind === "plain"
              ? <Fragment key={index}>{token.text}</Fragment>
              : <span key={index} className={token.kind === "string" ? s.string : s.comment}>{token.text}</span>
          ))}
        </pre>
      </div>
    </figure>
  );
}
