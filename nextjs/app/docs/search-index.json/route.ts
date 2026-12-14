import { docsSearchIndex } from "@/lib/docs-content";

/*
  The documentation search index as one static file.

  The search box used to receive this as a prop, which serialized the whole corpus --
  182,757 bytes of JSON, measured 2026-12-12 -- into the HTML of every documentation
  page: 45% of /docs/mcp's 404,657 bytes, and the same again on each of the other
  twenty-two section pages and the index. Built from the same `docsSearchIndex()` the
  pages render from, so a section cannot be searchable here and absent there, or the
  reverse. The box fetches it on first reach and the browser caches it across pages;
  an hour of staleness after a deploy costs an excerpt, never a link, because slugs
  and heading anchors are the addresses and they outlive the prose around them.
*/

export const dynamic = "force-static";

export function GET() {
  return Response.json(docsSearchIndex(), {
    headers: { "Cache-Control": "public, max-age=3600" },
  });
}
