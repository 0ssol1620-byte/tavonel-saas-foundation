import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "@/next.config.mjs";

const publicDir = resolve(import.meta.dirname, "../public");
const sourceDir = "/explore-sample/sec-source/";

describe("links inside the bundled SEC filings", () => {
  it("resolve to a public file or a redirect, so none answers 404", async () => {
    const redirected = new Set((await nextConfig.redirects!()).map((entry) => entry.source));
    const links = readdirSync(resolve(publicDir, `.${sourceDir}`))
      .filter((name) => name.endsWith(".html"))
      .flatMap((name) =>
        [...readFileSync(resolve(publicDir, `.${sourceDir}${name}`), "utf8").matchAll(/<a\b[^>]*?\shref="([^"#][^"]*)"/gi)].map(
          (match) => new URL(match[1], `https://tavonel.com${sourceDir}${name}`),
        ),
      )
      .filter((url) => url.hostname === "tavonel.com");

    expect(links.length, "the filings still carry relative links, so this test is not vacuous").toBeGreaterThan(0);
    for (const { pathname } of links) {
      expect(redirected.has(pathname) || existsSync(resolve(publicDir, `.${pathname}`)), pathname).toBe(true);
    }
  });
});
