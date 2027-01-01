import { DELIVERY_PART_BUDGET_TOKENS, estimateTokens } from "@/public/developer/tavonel-mcp.mjs";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { withDeadline, LAYOUT_LENS_TIMEOUT_MS } from "./remote-mcp-table-layout";
import { evidenceFamily, obj, type Call, type Handle, type Json } from "./remote-mcp-stages";
import { evidencePageUrl } from "./remote-mcp-ui";

/*
  Two additions to a remote MCP result, for hosts that draw no MCP Apps card:

    - page links: the workspace page opened on each cited region. The URL carries ids and a digest only; a
      signed-in member's session is the credential.
    - next_step: on an abstention, what the user can do about it.

  Where the tool's output schema is open (ask_world, search_world, get_evidence) they are sibling fields,
  `page_links` and `next_step`, of the result's JSON: in structuredContent, and in the text block when that
  is the same JSON. Never inside `citations`: the signed receipt's digest covers them
  (tavonel-verify-answer.mjs). Where the schema is closed, or the text is a delivery rendering
  (search_world), they are one more text block and every existing block is left as it was.

  `fetch` is not handled here: its delivery heading carries the link (lib/remote-mcp-facade.ts).
*/

const LINKS_MAX = 5;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const OPEN_SCHEMA = new Set(["ask_world", "search_world", "get_evidence"]);

export type PageLink = { evidence_id: string | null; page: number | null; url: string };
type Cited = { world: string; digest: string; evidenceId: string; page: number | null };

const text = (value: unknown) => (typeof value === "string" ? value : "");
const rows = (value: unknown): Json[] => (Array.isArray(value) ? value.flatMap((entry) => { const row = obj(entry); return row ? [row] : []; }) : []);
const pageOf = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 1 ? value as number : null);

export const pageLinkLine = (page: number | null, url: string) => `Open the cited ${page === null ? "region" : `page ${page}`} (signed-in workspace member): ${url}`;

const LENS_PATH = /^\/api\/v1\/world\/[^/]+\/evidence$/;

/** One request's whole-lens reads, made once: the card, the page layout and the page links all read the same rows. */
export function shareLensReads(call: Call): Call {
  const reads = new Map<string, Promise<unknown>>();
  return (request) => {
    if (request.method !== "GET" || !LENS_PATH.test(request.path)) return call(request);
    let read = reads.get(request.path);
    if (!read) {
      read = call(request);
      reads.set(request.path, read);
      read.catch(() => reads.delete(request.path));
    }
    return read;
  };
}

/** The regions a result names. `row` says the ids are evidence row ids already, so no lens read is needed. */
function citedBy(tool: string, args: Json, data: Json): { cited: Cited[]; row: boolean } {
  const of = (world: string, digest: string, evidenceId: unknown, page: unknown): Cited => ({ world, digest, evidenceId: text(evidenceId), page: pageOf(page) });
  if (tool === "ask_world" || tool === "search_world") {
    const world = text(args.collectionId);
    const digest = text(obj(data.temporal)?.manifestDigest) || text(obj(data.activeWorld)?.manifestDigest);
    const list = tool === "ask_world" ? rows(data.citations) : rows(obj(data.contextPacket)?.items);
    return { row: false, cited: list.map((entry) => of(world, digest, entry.evidenceId ?? (Array.isArray(entry.evidenceIds) ? entry.evidenceIds[0] : ""), entry.pageNumber1)) };
  }
  if (tool === "get_evidence") {
    const digest = text(obj(data.world)?.manifestDigest);
    return { row: true, cited: rows(data.evidence).map((entry) => of(text(args.collectionId), digest, entry.id, entry.page)) };
  }
  if (tool === "get_source_span") return { row: true, cited: [of(text(data.world_id), text(data.resolved_revision), data.evidence_id, data.page)] };
  if (tool === "ask_across_worlds") {
    const list = [...rows(data.evidence), ...rows(data.context_evidence)];
    return { row: true, cited: list.map((entry) => of(text(entry.world_id), text(entry.manifest_digest), entry.evidence_id, entry.page)) };
  }
  return { row: true, cited: [] };
}

function abstained(tool: string, data: Json): boolean {
  if (tool === "ask_world") return data.code === "ANSWER_ABSTAINED";
  if (tool === "search_world") return data.code === "SEARCH_EMPTY";
  if (tool === "ask_across_worlds") return data.verdict === "abstained";
  if (tool === "search") return obj(data.notice)?.code === "SEARCH_EMPTY";
  return false;
}

export const nextStep = (findWorlds: boolean) =>
  "Nothing here supports an answer to this question. Options for the user: ask again using the document's own terms; " +
  `check whether another World covers the subject or period (${findWorlds ? "find_worlds" : "list_worlds"}); ` +
  "or add the missing document or period in the workspace and compile it.";

export function createPageLinksFacade(input: { handle: Handle; call: Call; origin: string; findWorlds: boolean; lensTimeoutMs?: number }): Handle {
  const { handle, call, origin } = input;

  /**
   * The workspace page pins an evidence row (`<evidenceId>:<chunkId>`), and an answer cites the bare id: one
   * lens read maps them. Without it, or once the World has moved, the link opens the revision's evidence list.
   */
  async function links(cited: Cited[], alreadyRows: boolean): Promise<PageLink[]> {
    const usable = cited.filter((entry) => COLLECTION_ID_PATTERN.test(entry.world) && SHA256.test(entry.digest) && entry.evidenceId).slice(0, LINKS_MAX);
    if (usable.length === 0) return [];
    let lens: Json[] = [];
    if (!alreadyRows) {
      const { world, digest } = usable[0]!;
      try {
        const payload = obj(await withDeadline(call({ method: "GET", path: `/api/v1/world/${world}/evidence` }), input.lensTimeoutMs ?? LAYOUT_LENS_TIMEOUT_MS));
        if (obj(payload?.world)?.manifestDigest === digest) lens = rows(payload?.evidence);
      } catch { /* the revision-level link below */ }
    }
    const out = usable.map((entry): PageLink => {
      const rowId = alreadyRows ? entry.evidenceId
        : text(evidenceFamily(lens, entry.evidenceId).find((row) => entry.page === null || row.page === entry.page)?.id);
      const url = new URL(evidencePageUrl(origin, entry.world, entry.digest, rowId));
      if (!rowId) url.searchParams.delete("evidence");
      return { evidence_id: entry.evidenceId, page: entry.page, url: url.toString() };
    });
    return out.filter((link, index) => out.findIndex((other) => other.url === link.url) === index);
  }

  return async function pageLinks(message: unknown) {
    const { method, params } = (obj(message) ?? {}) as { method?: unknown; params?: { name?: unknown; arguments?: unknown } };
    const answered = await handle(message);
    const tool = params?.name;
    if (method !== "tools/call" || typeof tool !== "string" || tool === "fetch") return answered;
    // An addition: whatever goes wrong here, the base result is what the caller gets.
    try {
      const reply = obj(answered), result = obj(reply?.result);
      if (!reply || !result || result.isError !== false || !Array.isArray(result.content)) return answered;
      const structured = obj(result.structuredContent);
      const data = structured ?? obj(JSON.parse(text(obj(result.content[0])?.text)));
      if (!data) return answered;
      const { cited, row } = citedBy(tool, obj(params?.arguments) ?? {}, data);
      const found = await links(cited, row);
      const hint = abstained(tool, data) ? nextStep(input.findWorlds) : null;
      if (found.length === 0 && hint === null) return answered;
      const extra: Json = { ...(found.length > 0 ? { page_links: found } : {}), ...(hint === null ? {} : { next_step: hint }) };
      const first = text(obj(result.content[0])?.text);
      let payload: Json | null = null;
      if (OPEN_SCHEMA.has(tool)) { try { payload = obj(JSON.parse(first)); } catch { /* a delivery rendering */ } }
      const content = payload
        ? [{ ...(result.content[0] as Json), text: JSON.stringify({ ...payload, ...extra }, null, first.includes("\n") ? 2 : 0) }, ...result.content.slice(1)]
        : [...result.content, { type: "text", text: [...found.map((link) => pageLinkLine(link.page, link.url)), ...(hint === null ? [] : [`next_step: ${hint}`])].join("\n") }];
      // An addition never pushes a result over the one-result budget.
      if (content.reduce<number>((sum, entry) => sum + estimateTokens(text(obj(entry)?.text)), 0) > DELIVERY_PART_BUDGET_TOKENS) return answered;
      return {
        ...reply,
        result: { ...result, content, ...(structured && OPEN_SCHEMA.has(tool) ? { structuredContent: { ...structured, ...extra } } : {}) },
      };
    } catch {
      return answered;
    }
  };
}
