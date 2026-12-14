import type { ReactNode } from "react";

/**
 * The two inline marks the documentation data actually uses, and nothing else.
 *
 * The content is data rather than MDX on purpose -- a markdown pipeline would let a section carry
 * a heading level, a link or a script that nothing here checks. So exactly two marks render:
 * `**bold**`, and the backticks that the error catalogue, the parameter descriptions and the
 * response descriptions already write around header names, field names and route paths. Those
 * backticks were reaching the page as literal characters, which is worse than not writing them:
 * a reader sees punctuation where the author meant "this is a token you type".
 *
 * One function, shared by /docs and /api, because the same strings render on both.
 */
export function withMarks(text: string): ReactNode[] {
  /*
    Plain parts stay text nodes. Wrapping each one in a <span> cost a DOM element per
    fragment -- and, on /docs/errors, an RSC flight element per fragment on top of the
    markup -- for a wrapper no stylesheet selects. Empty split ends render nothing.
  */
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).flatMap<ReactNode>((part, index) => {
    if (part === "") return [];
    if (part.startsWith("**") && part.endsWith("**")) return [<strong key={index}>{part.slice(2, -2)}</strong>];
    if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) return [<code key={index}>{part.slice(1, -1)}</code>];
    return [part];
  });
}

/**
 * A route path with a deliberate break opportunity after each "/" and nowhere else (WO-UI-G).
 *
 * A path is read whole: `overflow-wrap: anywhere` split `/compile-jobs` mid-word on a phone, and `nowrap`
 * pushed the row wider than the screen. `<wbr>` carries no text, so the text content, copy and search are
 * the path exactly as written; the line may only end at a slash.
 */
export function pathWithBreaks(path: string): ReactNode[] {
  // No lookbehind: it is a SyntaxError on Safari before 16.4 and takes the client chunk down (walkthrough.test.ts).
  const parts = path.match(/[^/]+\/?|\//g) ?? [path];
  return parts.map((part, index) => (
    <span key={index}>{part}{index < parts.length - 1 ? <wbr /> : null}</span>
  ));
}
