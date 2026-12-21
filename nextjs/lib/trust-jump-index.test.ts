import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/*
  The V34 chrome reads the router; there is no router in a node test. Same stub as
  `lib/benchmarks-page.test.ts`, at the route this page is on.
*/
vi.mock("next/navigation", () => ({
  usePathname: () => "/trust",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
}));

const { default: TrustCenterPage } = await import("../app/trust/page");
const html = renderToStaticMarkup(createElement(TrustCenterPage));

/*
  /trust renders two of its three sections through child components (`TrustDisclosures`,
  `TrustProvisions`), whose `h2`s the jump-index tree walk cannot see. The page names the entries
  explicitly; this holds the rendered nav to the headings that are actually in the document.
*/
describe("/trust jump index", () => {
  it("renders an On this page index with all three sections", () => {
    const nav = /<nav[^>]*aria-label="On this page"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1];
    expect(nav, "the jump index was not rendered").toBeTruthy();
    const links = [...nav!.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
    expect(links).toEqual(["the-pages", "public-trust-resources", "trust-provisions-title"]);
    for (const id of links) {
      expect(html, `the jump link #${id} has no matching heading id`).toContain(`id="${id}"`);
    }
  });

  it("describes security.txt by the fields the file actually carries", () => {
    expect(html).toContain("reporting address, expiry, canonical URL and preferred languages");
    expect(html, "security.txt deliberately has no Policy field").not.toContain("reporting address, policy and preferred languages");
  });
});
