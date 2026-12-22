import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/*
  /api payload budget.

  The page was 1,260,535 bytes of HTML. About 124 KB of that was 218 Copy buttons (SVG and label
  markup) inside example-response disclosures that start closed, and the example body a second time
  as a prop of each one in the RSC payload. The buttons are now mounted when the disclosure first
  opens (`CopyWhenOpen`).

  What must NOT move is the documentation itself: every operation, every example response and
  every request snippet in all three languages stays in the markup, closed or not. This pins both
  halves -- the saving, and that nothing a reader or a crawler reads went with it.
*/

vi.mock("next/navigation", () => ({
  usePathname: () => "/api",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  notFound: () => {
    throw new Error("notFound");
  },
}));

const { default: ApiReferencePage } = await import("../app/api/page");
const { readApiReference } = await import("./api-reference");

const html = renderToStaticMarkup(await ApiReferencePage());
const reference = await readApiReference();
const count = (needle: RegExp) => (html.match(needle) ?? []).length;

describe("/api payload", () => {
  it("keeps every example response in the markup, closed or not", () => {
    const expected = reference.groups
      .flatMap((group) => group.endpoints)
      .flatMap((endpoint) => endpoint.responses)
      .filter((response) => response.example).length;
    expect(expected).toBeGreaterThan(0);
    expect(count(/aria-label="Example \d{3} response"/g)).toBe(expected);
  });

  it("keeps all three request languages for every operation", () => {
    expect(count(/aria-label="Request language"/g)).toBe(reference.operationCount);
    expect(count(/>Copy cURL</g)).toBe(reference.operationCount);
  });

  it("does not render a Copy button for each closed example response", () => {
    // The caption of an example response is its status and an empty slot until the disclosure opens.
    expect(count(/<figcaption><span>\d{3}<\/span><button/g)).toBe(0);
    expect(count(/<figcaption><span>\d{3}<\/span><span><\/span><\/figcaption>/g)).toBe(count(/aria-label="Example \d{3} response"/g));
  });

  it("stays under the byte budget for the server-rendered body", () => {
    // Rendered body: 521,524 bytes before, 402,076 after (full document incl. RSC payload: 1,260,535 before).
    expect(Buffer.byteLength(html)).toBeLessThan(420_000);
  });
});
