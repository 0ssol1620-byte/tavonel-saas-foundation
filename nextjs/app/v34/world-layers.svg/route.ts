import { publicCorpusIdsSha256, readPublicCorpus } from "@/lib/v34/public-corpus";
import { renderStaticSvg } from "@/lib/v34/world-geometry";

/*
  The static overview of the public reference corpus: the pre-hydration image of the home hero and
  /world, and the last fallback when neither WebGL nor Canvas2D is available. Drawn from the same
  layout and projection as the two live renderers, so all 567 records and 1,513 relationships are
  in it. Rendered from the hash-verified corpus; nothing is typed in.

  Rendered once per server. The handler sends the plain bytes and names no content-encoding: from
  next 15.5.29 a route handler's content-encoding and content-length are dropped on the way out, so a
  body compressed here would reach the browser unlabelled and unreadable. Compression is left to what
  serves the app. It is not `force-static`; the Cache-Control value is the one the prerender carried.
*/

let memo: Uint8Array<ArrayBuffer> | null = null;

function body() {
  if (memo) return memo;
  const corpus = readPublicCorpus();
  memo = new TextEncoder().encode(renderStaticSvg(corpus, { idsSha: publicCorpusIdsSha256(corpus) }));
  return memo;
}

export function GET() {
  return new Response(body(), { headers: { "content-type": "image/svg+xml", "cache-control": "s-maxage=31536000" } });
}
