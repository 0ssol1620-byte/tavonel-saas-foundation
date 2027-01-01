import { DELIVERY_PART_BUDGET_TOKENS, estimateTokens } from "@/public/developer/tavonel-mcp.mjs";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { LAYOUT_SCHEMA, layoutCells, renderLayoutText, type LayoutCell, type PageLayout } from "./table-layout";

/*
  WO-E2E-1: the page layout on search_world and ask_world, behind TAVONEL_REMOTE_MCP_TABLE_LAYOUT.
  Flag off, the route never builds this and the two results are unchanged.

  Those two tools return the cells a query matched, as lines: "March 29, 2024", "643", "Net income".
  Which heading sits over which number is not in the lines, and the order the delivery prints them in
  (page, top edge, left edge, in per mille) splits a printed row whenever two boxes differ by one per
  mille. This layer adds, to a successful result and nothing else:

    - one more text block: the page rebuilt as rows, with each number tagged with its column heading
      (lib/table-layout.ts says when it refuses to tag);
    - `_meta["tavonel/page_layout"]`: the same layout as data, with each cell's evidence row id and box.

  Existing content blocks, structuredContent and every other field are untouched. The page is the whole
  page of each page a result cites (one read of the evidence lens, the read `fetch` makes), because a
  query that matched "643" did not necessarily match the heading above it.

  It never states a heading it cannot see: when the lens cannot be read, the World moved since the
  search, or the result will not fit the tool-result budget, the result is returned as it was, with
  `_meta["tavonel/page_layout"].status` naming why. No route feature, rank or score is copied.
*/

type Json = Record<string, unknown>;
type Handle = (message: unknown) => Promise<unknown>;
type Call = (request: { method: string; path: string; body?: unknown }) => Promise<unknown>;

const obj = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : null);
const SHA256 = /^sha256:[a-f0-9]{64}$/;
export const LAYOUT_META_KEY = "tavonel/page_layout";
/** Pages whose full layout one result carries. A result cites few pages; the rest are not expanded. */
export const LAYOUT_PAGES_MAX = 3;
const ROW_STEPS = [150, 80, 40, 20] as const;

type Hit = { sourceVersionId: string; page: number };
type Found = { hits: Hit[]; own: LayoutCell[]; digest: string | null };

const isBox = (value: unknown): value is [number, number, number, number] =>
  Array.isArray(value) && value.length === 4 && value.every((entry) => typeof entry === "number" && Number.isFinite(entry));

/** The cells a search_world / ask_world result itself names: what it can lay out with no second read. */
function foundIn(tool: string, payload: Json): Found | null {
  const digest = obj(payload.activeWorld)?.manifestDigest;
  const d = typeof digest === "string" && SHA256.test(digest) ? digest : null;
  const rows = tool === "search_world"
    ? obj(payload.contextPacket)?.items
    : payload.citations;
  if (!Array.isArray(rows)) return null;
  const hits: Hit[] = [];
  const own: LayoutCell[] = [];
  for (const raw of rows) {
    const row = obj(raw);
    if (!row || typeof row.sourceVersionId !== "string" || !Number.isSafeInteger(row.pageNumber1) || (row.pageNumber1 as number) < 1) continue;
    const page = row.pageNumber1 as number;
    if (!hits.some((hit) => hit.sourceVersionId === row.sourceVersionId && hit.page === page)) hits.push({ sourceVersionId: row.sourceVersionId, page });
    const text = tool === "search_world" ? row.text : row.excerpt;
    const id = tool === "search_world" ? row.unitId : (Array.isArray(row.evidenceIds) ? row.evidenceIds[0] : row.evidenceId);
    if (typeof text === "string" && typeof id === "string" && isBox(row.bbox1000)) {
      own.push({ id, sourceVersionId: row.sourceVersionId, page, bbox: row.bbox1000, text });
    }
  }
  return { hits, own, digest: d };
}

type Appended = { layouts: PageLayout[]; status: "page_read" | "cited_regions_only"; reason?: string; notExpanded: number };

/** How long the layer waits for its one extra evidence-lens read before returning the base result as it was. */
export const LAYOUT_LENS_TIMEOUT_MS = 8000;

export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("LENS_TIMEOUT")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function expand(tool: string, call: Call, world: string, found: Found, timeoutMs: number): Promise<Appended> {
  const wanted = found.hits.slice(0, LAYOUT_PAGES_MAX);
  const notExpanded = found.hits.length - wanted.length;
  let reason = "";
  try {
    const lens = obj(await withDeadline(call({ method: "GET", path: `/api/v1/world/${world}/evidence` }), timeoutMs));
    if (lens?.code !== "OK" || !Array.isArray(lens.evidence)) throw new Error("LENS_SHAPE");
    if (found.digest === null || obj(lens.world)?.manifestDigest !== found.digest) throw new Error("WORLD_MOVED");
    const cells: LayoutCell[] = [];
    for (const raw of lens.evidence) {
      const row = obj(raw);
      if (!row || typeof row.id !== "string" || typeof row.sourceVersionId !== "string" || typeof row.excerpt !== "string" || !isBox(row.bbox)) continue;
      if (wanted.some((hit) => hit.sourceVersionId === row.sourceVersionId && hit.page === row.page)) {
        cells.push({ id: row.id, sourceVersionId: row.sourceVersionId, page: row.page as number, bbox: row.bbox, text: row.excerpt });
      }
    }
    // A page the lens no longer holds is not a page this layout can vouch for.
    if (wanted.every((hit) => cells.some((cell) => cell.sourceVersionId === hit.sourceVersionId && cell.page === hit.page))) {
      return { layouts: layoutCells(cells), status: "page_read", notExpanded };
    }
    throw new Error("PAGE_NOT_IN_LENS");
  } catch (error) {
    reason = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "LENS_UNREADABLE";
  }
  // Only the cited cells are visible: rows, and no heading for any of them. A neighbouring column's heading
  // must never be given to the only column in view.
  const own = found.own.filter((cell) => wanted.some((hit) => hit.sourceVersionId === cell.sourceVersionId && hit.page === cell.page));
  return { layouts: layoutCells(own, { bind: false }), status: "cited_regions_only", reason, notExpanded };
}

/**
 * Fits the layout under the tool-result budget: text AND the structured pages that ride in `_meta` are
 * counted, and both are cut to the same number of rows per page until they fit. Null when none fits.
 */
export function fitLayout(layouts: readonly PageLayout[], spentTokens: number): { text: string; pages: PageLayout[] } | null {
  if (layouts.length === 0) return null;
  for (const rows of ROW_STEPS) {
    const text = renderLayoutText(layouts, rows);
    const pages = layouts.map((layout) => (layout.rows.length > rows ? { ...layout, rows: layout.rows.slice(0, rows), rows_not_shown: layout.rows.length - rows } : layout));
    if (spentTokens + estimateTokens(text) + estimateTokens(JSON.stringify(pages)) <= DELIVERY_PART_BUDGET_TOKENS) return { text, pages };
  }
  return null;
}

/** Adds the layout to one successful tool result, or says in `_meta` why it did not. */
export async function withPageLayout(
  tool: "search_world" | "ask_world", args: unknown, result: Json, call: Call, options: { lensTimeoutMs?: number } = {},
): Promise<Json> {
  const meta = (status: string, extra: Json = {}): Json => ({ ...result, _meta: { ...(obj(result._meta) ?? {}), [LAYOUT_META_KEY]: { schema: LAYOUT_SCHEMA, status, ...extra } } });
  const world = obj(args)?.collectionId;
  if (typeof world !== "string" || !COLLECTION_ID_PATTERN.test(world)) return meta("unavailable", { reason: "NO_WORLD" });
  const blocks = Array.isArray(result.content) ? result.content as unknown[] : null;
  if (blocks === null) return meta("unavailable", { reason: "NO_CONTENT" });
  let payload = obj(result.structuredContent);
  if (payload === null) {
    // ask_world without output schemas answers as one JSON text block.
    try { payload = obj(JSON.parse(String(obj(blocks[0])?.text))); } catch { payload = null; }
  }
  const found = payload === null ? null : foundIn(tool, payload);
  if (found === null || found.hits.length === 0) return meta("unavailable", { reason: "NO_CITED_PAGE" });

  const appended = await expand(tool, call, world, found, options.lensTimeoutMs ?? LAYOUT_LENS_TIMEOUT_MS);
  if (appended.layouts.length === 0) return meta("unavailable", { reason: appended.reason ?? "NO_CELLS" });
  const fit = fitLayout(appended.layouts, blocks.reduce<number>((sum, block) => sum + estimateTokens(String(obj(block)?.text ?? "")), 0));
  if (fit === null) return meta("unavailable", { reason: "OVER_TOOL_RESULT_BUDGET" });
  return {
    ...result,
    content: [...blocks, { type: "text", text: fit.text }],
    _meta: {
      ...(obj(result._meta) ?? {}),
      [LAYOUT_META_KEY]: {
        schema: LAYOUT_SCHEMA, status: appended.status, ...(appended.reason ? { reason: appended.reason } : {}),
        // A search_world row is a retrieval unit, not an evidence row: say so when the ids are the units'.
        ...(appended.status === "cited_regions_only" && tool === "search_world" ? { id_kind: "retrieval_unit" } : {}),
        ...(appended.notExpanded > 0 ? { pages_not_expanded: appended.notExpanded } : {}),
        pages: fit.pages,
      },
    },
  };
}

export function createTableLayoutFacade(input: { handle: Handle; call: Call }): Handle {
  return async function layoutFacade(message: unknown) {
    const { id, method, params } = (obj(message) ?? {}) as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } };
    const answered = await input.handle(message);
    if (method !== "tools/call" || (params?.name !== "search_world" && params?.name !== "ask_world")) return answered;
    // This layer is an addition: whatever goes wrong inside it, the base result is what the caller gets.
    try {
      const result = obj(obj(answered)?.result);
      if (!result || result.isError !== false) return answered;
      return { jsonrpc: "2.0", id, result: await withPageLayout(params.name, params.arguments, result, input.call) };
    } catch {
      return answered;
    }
  };
}
