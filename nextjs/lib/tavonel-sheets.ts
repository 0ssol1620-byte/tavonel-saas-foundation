import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/*
  2026-12-08, the `/` LCP lane after #299.

  `app/tavonel.css` was one sheet for the whole site: 1,295 style rules, 132,554 bytes as the chunk
  `next build` emitted, of which `/` matched 37. It is now the base sheet plus one sheet per
  surface, and each route imports the sheets whose classes it draws (`lib/tavonel-css-scope.test.ts`
  pins which). The cascade is the same cascade -- same layers, same order -- so a contract that
  reads the global styles for a rule reads all of them, in the order a page receives them.
*/

export const TAVONEL_SHEETS = [
  "app/tavonel.css",
  "app/tavonel-public.css",
  "app/tavonel-docs.css",
  "app/tavonel-workspace.css",
  "app/tavonel-connect.css",
  "app/tavonel-pricing.css",
  "app/tavonel-trust.css",
  "app/tavonel-solutions.css",
  "app/tavonel-product.css",
  "app/tavonel-stories.css",
];

/** Every global sheet, concatenated in cascade order, with the line endings a contract expects. */
export function readTavonelSheets(root: string = process.cwd()): string {
  return TAVONEL_SHEETS.map((path) => readFileSync(resolve(root, path), "utf8"))
    .join("\n")
    .replace(/\r\n/g, "\n");
}
