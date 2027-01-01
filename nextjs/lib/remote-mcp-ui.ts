import { trustOf } from "./document-content-trust";
import { COMPILE_PROGRESS_HTML, DIFF_CARD_HTML, EVIDENCE_CARD_HTML } from "./remote-mcp-ui-html";
import { diffPairs, type DiffPair } from "./remote-mcp-ui-diff";
import { obj, type Call, type Handle, type Json } from "./remote-mcp-stages";
import type { WorldReadModel } from "./world-read-model";

/*
  MCP Apps (extension io.modelcontextprotocol/ui, specification 2026-01-26), behind TAVONEL_REMOTE_MCP_UI.

  Three read-only HTML views at ui://tavonel/evidence, ui://tavonel/diff and ui://tavonel/compile-progress, the tools linked to them through
  `_meta.ui.resourceUri`, and the data a view draws in the result's `_meta["tavonel.com/card"]` (delivered to
  the view, not added to the model's context). `content` is what it was, so a host without UI reads the same
  answer. `structuredContent` is added only where it was missing and the text is one JSON object: a host that
  prefers it over the text must not lose a second text block (the table layout) by it.

  With TAVONEL_REMOTE_MCP_UI_PAGE_IMAGES, an evidence card also carries the cited pages as JPEG data URLs
  (lib/remote-mcp-page-image.ts). Inline, so the host's default CSP (img-src data:) draws them and no URL to
  a workspace file exists.

  get_compile_status (served only with TAVONEL_REMOTE_MCP_STAGE3_TOOLS) carries its status in
  `_meta["tavonel.com/progress"]` instead of a card, and its view polls that same tool through the host.

  A card is an addition: whatever fails while building one, the tool's result is what it was.
  The views are static and hold no tenant data, so reading them needs no token.

  Resource metadata (UI_RESOURCE_META). Each view is one inline document that loads nothing: no request, no
  external script, style, font or image (a page image is a data: URL), so both CSP domain lists are empty.
  The app's domain goes in ChatGPT's alias key and not in `_meta.ui.domain`: that field's format differs by
  host, and Claude refuses to draw a view whose value is not its own hash of the server URL.
*/

export const UI_MIME_TYPE = "text/html;profile=mcp-app";
export const UI_EVIDENCE_URI = "ui://tavonel/evidence";
export const UI_DIFF_URI = "ui://tavonel/diff";
export const UI_PROGRESS_URI = "ui://tavonel/compile-progress";
export const UI_CARD_META_KEY = "tavonel.com/card";
export const UI_PROGRESS_META_KEY = "tavonel.com/progress";
export const UI_RESOURCE_META = {
  ui: { prefersBorder: true, csp: { connectDomains: [] as string[], resourceDomains: [] as string[] } },
  "openai/widgetDomain": "https://tavonel.com",
};

export const UI_TOOL_RESOURCES: Readonly<Record<string, string>> = {
  ask_world: UI_EVIDENCE_URI,
  get_evidence: UI_EVIDENCE_URI,
  get_source_span: UI_EVIDENCE_URI,
  fetch: UI_EVIDENCE_URI,
  get_revision_diff: UI_DIFF_URI,
  compare_vintages: UI_DIFF_URI,
  get_compile_status: UI_PROGRESS_URI,
};

const VIEWS = [
  { uri: UI_EVIDENCE_URI, name: "Evidence card", description: "A cited region: page, position on the page, source sha256 and a link to the page.", html: EVIDENCE_CARD_HTML },
  { uri: UI_DIFF_URI, name: "Revision diff card", description: "Before and after passages of two World revisions, with changed and rounded figures marked.", html: DIFF_CARD_HTML },
  { uri: UI_PROGRESS_URI, name: "Compile progress", description: "One compile job's state, stage and document count, refreshed while it runs.", html: COMPILE_PROGRESS_HTML },
];
const listed = () => VIEWS.map(({ uri, name, description }) => ({ uri, name, description, mimeType: UI_MIME_TYPE }));

/** The fields of a get_compile_status answer the progress view draws; nothing the text answer does not hold. */
const PROGRESS_FIELDS = ["job_id", "state", "terminal", "compilation_mode", "collection_id", "documents_total", "documents_ready", "blocked_count", "error_code", "created_at", "updated_at", "settled_at"];

const ITEMS_MAX = 5;
const EXCERPT_MAX = 600;

/**
 * The resources/* messages this layer answers by itself, without a token: a read of a ui://tavonel view
 * always, and the two lists when the tenant resources (TAVONEL_REMOTE_MCP_RESOURCES) are off. Null otherwise.
 */
export function staticUiReply(message: unknown, options: { resourcesOn: boolean }): Json | null {
  const { id, method, params } = (obj(message) ?? {}) as { id?: unknown; method?: unknown; params?: unknown };
  if (method === "resources/read") {
    const uri = obj(params)?.uri;
    if (typeof uri !== "string" || !uri.startsWith("ui://")) {
      return options.resourcesOn ? null : { jsonrpc: "2.0", id, error: { code: -32002, message: "NOT_FOUND", data: { code: "NOT_FOUND" } } };
    }
    const view = VIEWS.find((entry) => entry.uri === uri);
    if (!view) return { jsonrpc: "2.0", id, error: { code: -32002, message: "NOT_FOUND", data: { code: "NOT_FOUND" } } };
    return { jsonrpc: "2.0", id, result: { contents: [{ uri, mimeType: UI_MIME_TYPE, text: view.html, _meta: UI_RESOURCE_META }] } };
  }
  if (options.resourcesOn) return null;
  if (method === "resources/list") return { jsonrpc: "2.0", id, result: { resources: listed() } };
  if (method === "resources/templates/list") return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
  return null;
}

/* ---------------------------------------------------------------- card data */

type Item = { evidenceId: string; sourceVersionId: string; page: number | null; bbox: number[] | null; excerpt: string; sha256: string | null; url: string | null; instructionLike: boolean };

const text = (value: unknown) => (typeof value === "string" ? value : "");
const isBbox = (value: unknown): value is number[] => Array.isArray(value) && value.length === 4 && value.every((entry) => Number.isFinite(entry));
const rows = (value: unknown): Json[] => (Array.isArray(value) ? value.flatMap((entry) => { const row = obj(entry); return row ? [row] : []; }) : []);

/** The workspace's page viewer, opened on one region of one revision. A signed-in member's session is the only credential. */
export const evidencePageUrl = (origin: string, world: string, digest: string, evidenceId: string) =>
  `${origin}/workspace/world?${new URLSearchParams({ collection: world, manifest: digest, lens: "evidence", evidence: evidenceId }).toString()}`;

export type DiffModels = { left: WorldReadModel; right: WorldReadModel };

/** The extension entry `initialize` declares under `capabilities.extensions`. */
export const UI_EXTENSION = { "io.modelcontextprotocol/ui": { mimeTypes: [UI_MIME_TYPE] } };

export function createUiFacade(input: { handle: Handle; call: Call; origin: string; diffModels?: WeakMap<object, DiffModels>; pageImages?: boolean }): Handle {
  const { handle, call, origin } = input;

  const item = (row: Json, world: string, digest: string | null): Item => {
    const evidenceId = text(row.id);
    const excerpt = text(row.excerpt);
    return {
      evidenceId,
      sourceVersionId: text(row.sourceVersionId),
      page: Number.isSafeInteger(row.page) ? row.page as number : null,
      bbox: isBbox(row.bbox) ? row.bbox : null,
      excerpt: excerpt.length > EXCERPT_MAX ? `${excerpt.slice(0, EXCERPT_MAX)}…` : excerpt,
      sha256: typeof row.digest === "string" ? row.digest : null,
      url: digest && evidenceId ? evidencePageUrl(origin, world, digest, evidenceId) : null,
      instructionLike: trustOf(excerpt).instructionLike,
    };
  };

  /** The evidence rows of the World, only while it is still the revision the answer came from. */
  async function lens(world: string, digest: string, knownAt: string | null): Promise<Json[]> {
    const suffix = knownAt === null ? "" : `?known_at=${encodeURIComponent(knownAt)}`;
    const payload = obj(await call({ method: "GET", path: `/api/v1/world/${world}/evidence${suffix}` }));
    return obj(payload?.world)?.manifestDigest === digest ? rows(payload?.evidence) : [];
  }
  /** A cited evidence id is bare; the lens rows are `<evidenceId>:<chunkId>`. */
  const rowFor = (all: Json[], evidenceId: string, page: unknown) =>
    all.find((row) => (row.id === evidenceId || text(row.id).startsWith(`${evidenceId}:`)) && (page === null || page === undefined || row.page === page));

  /** `images` only when at least one cited page could be drawn; anything that fails leaves the card as it was. */
  async function evidenceCard(items: Item[], total: number, world: string, digest: string | null): Promise<Json> {
    const card = { kind: "evidence", total, items };
    const wanted = items.filter((entry) => entry.evidenceId && entry.bbox).map((entry) => entry.evidenceId);
    if (!input.pageImages || !digest || wanted.length === 0) return card;
    try {
      const query = new URLSearchParams({ manifest: digest, evidence: wanted.join(",") });
      const payload = obj(await call({ method: "GET", path: `/api/v1/world/${encodeURIComponent(world)}/page-images?${query.toString()}` }));
      const images = rows(payload?.images);
      return images.length === 0 ? card : { ...card, images };
    } catch {
      return card;
    }
  }

  async function cardFor(tool: string, args: Json, data: Json): Promise<Json | null> {
    if (tool === "get_evidence") {
      const all = rows(data.evidence), world = text(args.collectionId), digest = text(obj(data.world)?.manifestDigest) || null;
      return evidenceCard(all.slice(0, ITEMS_MAX).map((row) => item(row, world, digest)), all.length, world, digest);
    }
    if (tool === "get_source_span") {
      const world = text(data.world_id), digest = text(data.resolved_revision);
      return evidenceCard([item({ ...data, id: data.evidence_id, sourceVersionId: data.source_version_id }, world, digest)], 1, world, digest);
    }
    if (tool === "fetch") {
      const meta = obj(data.metadata) ?? {};
      const world = text(meta.world_id), digest = text(meta.manifest_digest), pages = Array.isArray(meta.pages) ? meta.pages : [];
      const wanted = Array.isArray(meta.evidence_ids) ? meta.evidence_ids.filter((id): id is string => typeof id === "string") : [];
      const all = await lens(world, digest, typeof meta.known_at === "string" ? meta.known_at : null);
      const found = all.filter((row) => wanted.some((id) => row.id === id || text(row.id).startsWith(`${id}:`)) && pages.includes(row.page));
      return found.length === 0 ? null : evidenceCard(found.slice(0, ITEMS_MAX).map((row) => item(row, world, digest)), found.length, world, digest);
    }
    if (tool === "ask_world") {
      const citations = rows(data.citations), world = text(args.collectionId), digest = text(obj(data.activeWorld)?.manifestDigest);
      // The citation carries no sha256 and no row id; the lens does. Without it the card still shows page, region and text.
      const all = citations.length === 0 ? [] : await lens(world, digest, null).catch(() => []);
      return evidenceCard(citations.slice(0, ITEMS_MAX).map((citation) => {
        const row = rowFor(all, text(citation.evidenceId), citation.pageNumber1);
        return item({
          id: row?.id ?? "", sourceVersionId: citation.sourceVersionId, page: citation.pageNumber1, bbox: citation.bbox1000,
          excerpt: citation.excerpt, digest: row?.digest,
        }, world, digest || null);
      }), citations.length, world, digest || null);
    }
    return null;
  }

  function diffCard(data: Json): Json {
    const world = text(data.world_id), from = text(data.from), to = text(data.to);
    const models = input.diffModels?.get(data);
    const link = (side: DiffPair["before"], digest: string) => ({ ...side, url: side.evidenceId ? evidencePageUrl(origin, world, digest, side.evidenceId) : null });
    const pairs = models ? diffPairs(models.left, models.right).map((pair) => ({ ...pair, before: link(pair.before, from), after: link(pair.after, to) })) : [];
    return { kind: "diff", from, to, identical: data.identical === true, summary: data.summary, pairs };
  }

  async function decorate(name: string, args: Json, answered: unknown): Promise<unknown> {
    const reply = obj(answered), result = obj(reply?.result);
    if (!reply || !result || result.isError === true) return answered;
    try {
      const content = Array.isArray(result.content) ? result.content : [];
      let data = obj(result.structuredContent);
      let added: Json | null = null;
      if (!data) {
        const first = text(obj(content[0])?.text);
        data = obj(JSON.parse(first));
        if (content.length === 1) added = data;
      }
      if (!data) return answered;
      const uri = UI_TOOL_RESOURCES[name];
      const card = uri === UI_PROGRESS_URI ? Object.fromEntries(PROGRESS_FIELDS.filter((field) => field in data!).map((field) => [field, data![field]]))
        : uri === UI_DIFF_URI ? diffCard(data) : await cardFor(name, args, data);
      if (!card) return answered;
      const key = uri === UI_PROGRESS_URI ? UI_PROGRESS_META_KEY : UI_CARD_META_KEY;
      return { ...reply, result: { ...result, ...(added ? { structuredContent: added } : {}), _meta: { ...(obj(result._meta) ?? {}), [key]: card } } };
    } catch {
      return answered;
    }
  }

  return async function ui(message: unknown) {
    const { method, params } = (obj(message) ?? {}) as { method?: unknown; params?: unknown };
    const answered = await handle(message);
    const reply = obj(answered), result = obj(reply?.result);
    if (method === "initialize") {
      return reply && result ? { ...reply, result: { ...result, capabilities: { ...(obj(result.capabilities) ?? {}), resources: {}, extensions: { ...(obj(obj(result.capabilities)?.extensions) ?? {}), ...UI_EXTENSION } } } } : answered;
    }
    if (method === "tools/list" && reply && Array.isArray(result?.tools)) {
      return { ...reply, result: { ...result, tools: result.tools.map((tool) => {
        const entry = obj(tool), uri = entry && typeof entry.name === "string" && Object.hasOwn(UI_TOOL_RESOURCES, entry.name) ? UI_TOOL_RESOURCES[entry.name] : undefined;
        return uri ? { ...entry, _meta: { ...(obj(entry!._meta) ?? {}), ui: { resourceUri: uri } } } : tool;
      }) } };
    }
    // The tenant resources' list: the two views go on its first page, beside them.
    if (method === "resources/list" && reply && Array.isArray(result?.resources) && obj(params)?.cursor === undefined) {
      return { ...reply, result: { ...result, resources: [...listed(), ...result.resources] } };
    }
    const name = obj(params)?.name;
    if (method !== "tools/call" || typeof name !== "string" || !Object.hasOwn(UI_TOOL_RESOURCES, name)) return answered;
    return decorate(name, obj(obj(params)?.arguments) ?? {}, answered);
  };
}
