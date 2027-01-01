import { NextResponse } from "next/server";
import {
  bindConsumerContext,
  releaseConsumerContext,
  resolveBoundSnapshot,
  snapshotOf,
} from "@/lib/consumer-context-api";
import { checkConnectorSourceAccessForViewer } from "@/lib/connector-source-access";
import { admitsDerivedCustomerData } from "@/lib/derived-data-admission";
import { looksLikeInstructionContent } from "@/lib/document-content-trust";
import { memberCollectionScopeRefusal } from "@/lib/member-source-scope";
import { tokens } from "@/lib/lexical-tokens";
import { loadWorldHeads, wordsHeldByRun } from "@/lib/retrieval-store";
import { supersessionNotices } from "@/lib/source-replacement-notice";
import { subjectTerms } from "@/lib/v2-world-router";
import { authorizeFoundationRequest, type FoundationPrincipal } from "@/lib/developer-auth";
import { COLLECTION_ID_PATTERN } from "@/lib/immutable-keys";
import {
  ACTIVE_WORLD_PAGE_DEFAULT,
  ACTIVE_WORLD_PAGE_MAX,
  listFoundationActiveWorlds,
} from "@/lib/world-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const NO_STORE = { "Cache-Control": "no-store" };
const storeStatus = (code: string) => (code === "WORLD_STORE_READ_FAILED" || code === "WORLD_STORE_NOT_CONFIGURED" ? 503 : 400);
// ponytail: a member's page reads the package of every World it passes to learn its sources, so the
// walk is bounded; past MEMBER_SCAN_PAGES full store pages it refuses rather than guess. Upgrade path:
// a stored per-World source set.
const MEMBER_SCAN_PAGES = 4;

/*
  A member's page (WO-C-T3): only Worlds whose every source is in their scope, and nothing about
  the others -- no count, no id. The cursor is therefore always the id of a World this page
  returned, never one it dropped, which is why the walk continues past dropped rows instead of
  handing back the store's own cursor. A last page may come back empty.
*/
async function memberPage(principal: FoundationPrincipal, limit: number, cursor: string | null) {
  type World = Extract<Awaited<ReturnType<typeof listFoundationActiveWorlds>>, { ok: true }>["worlds"][number];
  const kept: World[] = [];
  let after = cursor;
  for (let page = 0; page < MEMBER_SCAN_PAGES; page++) {
    const listed = await listFoundationActiveWorlds(principal.workspaceKey, { limit: ACTIVE_WORLD_PAGE_MAX, cursor: after });
    if (!listed.ok) return { ok: false as const, code: listed.code, status: storeStatus(listed.code) };
    const refusals = await Promise.all(listed.worlds.map((world) =>
      memberCollectionScopeRefusal(principal, world.collectionId, world.manifestDigest)));
    for (const [index, world] of listed.worlds.entries()) {
      const refusal = refusals[index];
      if (refusal?.status === 503) return { ok: false as const, code: refusal.code, status: 503 };
      if (refusal) continue;
      kept.push(world);
      if (kept.length === limit) return { ok: true as const, worlds: kept, nextCursor: world.collectionId };
    }
    if (listed.nextCursor === null) return { ok: true as const, worlds: kept, nextCursor: null };
    after = listed.nextCursor;
  }
  return { ok: false as const, code: "MEMBER_SOURCE_SCOPE_UNAVAILABLE", status: 503 };
}

const SOURCE_NAMES_MAX = 3;
const NAME_MAX = 80;

/*
  The server keeps no file names (they live in the uploader's browser, lib/document-names.ts) and a
  World has no title, so a source is named from what its first page says: an SEC cover's registrant
  and form, else the first line.
*/
function sourceName(text: string): string | null {
  const cover = text.search(/\(\s*exact name of (the )?registrant/i);
  const registrant = cover < 0 ? "" : (text.slice(0, cover).trim().split("\n").pop() ?? "")
    .replace(/^.*commission file (number|no\.?)\s*:?\s*[\d-]*/i, "").trim();
  const form = /\bform\s+(10-[kq]|8-k|20-f|40-f|s-[14])\b/i.exec(text)?.[1]?.toUpperCase();
  const first = text.split("\n").map((line) => line.replace(/^[\s#*|>_-]+/, "").trim()).find((line) => line.length >= 4);
  const name = registrant.length >= 2 && registrant.length <= NAME_MAX
    ? `${registrant}${form ? ` — Form ${form}` : ""}`
    : first;
  const clean = name?.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, NAME_MAX);
  return clean && !looksLikeInstructionContent(clean) ? clean : null;
}

const KEYWORDS_MAX = 400;
/** `?match=` words looked up in each World's whole index; a longer query keeps its first ones. */
const MATCH_WORDS_MAX = 8;

/*
  The distinct words of each source's first page, in reading order, so a topic the name does not say can still be found.
  A bag of words rather than lines: it carries the subject and not the text. Each document gets an equal share.
*/
function keywordsOf(texts: readonly string[]): string[] {
  const share = Math.max(20, Math.floor(KEYWORDS_MAX / texts.length));
  return [...new Set(texts.flatMap((text) => [...new Set(tokens(text))].filter((word) => word.length <= 40).slice(0, share)))]
    .slice(0, KEYWORDS_MAX);
}

/*
  Adds `title`, `source_names` and `document_count` (and `keywords` for `?keywords=true`) to a page. With `&match=`, the
  keywords also carry those of its words that any page of the sources holds. The words come out of documents, so
  they need the scope that reads a World (`worlds:read`) and every source behind them readable by
  this viewer; a row that fails either, or has no search index, is listed as before. While the
  customer-data gate refuses those sources, the row keeps its count and carries none of the words.
*/
async function withLabels<T extends { collectionId: string; manifestDigest: string }>(principal: FoundationPrincipal, worlds: T[], wantKeywords: boolean, match: readonly string[]) {
  if (!principal.scopes.includes("worlds:read")) return worlds;
  const heads = await loadWorldHeads(principal.workspaceKey, worlds);
  return Promise.all(worlds.map(async (world) => {
    const head = heads.get(world.collectionId);
    if (!head || head.documents.length === 0) return world;
    const access = await checkConnectorSourceAccessForViewer(
      principal.workspaceKey, head.documents.map((document) => document.documentId), principal.userId,
    ).catch(() => null);
    if (!access?.ok) return world;
    // The same gate that refuses search and ask: a first line is customer data too. An error refuses.
    const admitted = await admitsDerivedCustomerData(
      principal.workspaceKey, head.documents.map((document) => document.documentId),
    ).catch(() => false);
    const names = admitted
      ? [...new Set(head.documents.flatMap((document) => sourceName(document.text) ?? []))].slice(0, SOURCE_NAMES_MAX)
      : [];
    // Behind the same checks as the names; only on request, since a page of them is large.
    let keywords = admitted && wantKeywords ? keywordsOf(head.documents.map((document) => document.text)) : [];
    if (admitted && wantKeywords && match.length > 0) {
      const unlisted = match.filter((word) => !keywords.includes(word));
      keywords = [...keywords, ...await wordsHeldByRun(principal.workspaceKey, head, unlisted)];
    }
    return {
      ...world,
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(names.length > 0 ? { title: names.join(" · ").slice(0, 120), source_names: names } : {}),
      ...(head.complete ? { document_count: head.documents.length } : {}),
    };
  }));
}

/*
  GET /v1/collections -- the workspace's active Worlds (audit X01).

  This is the endpoint whose absence the MCP server documented: `get_world` needed a collection
  id, nothing listed them, and an agent holding only an API key had no way to discover one
  without a person pasting it in. The honest answer was to say so; the better answer is to
  build the read, which is what this is.

  Only active Worlds appear. A candidate nobody promoted is not discoverable here, because
  discovery that surfaced unaccepted candidates would hand an agent a list in which some
  entries are organizational truth and some are not.

  The workspace comes from the authorized principal and nowhere else -- there is no workspace
  query parameter, and `listFoundationActiveWorlds` takes the key as a required argument it
  puts on every request. A key cannot widen its own scope by asking differently.
*/
export async function GET(request: Request) {
  const auth = await authorizeFoundationRequest(request, "collections:read", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  // No collection in this path: a bound context's own collection is what the list narrows to.
  const binding = bindConsumerContext(request.headers, auth.principal, { scope: "collections:read", collectionId: null });
  if (!binding.ok) return NextResponse.json({ code: binding.code }, { status: binding.status, headers: NO_STORE });

  const params = new URL(request.url).searchParams;
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? ACTIVE_WORLD_PAGE_DEFAULT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > ACTIVE_WORLD_PAGE_MAX) {
    return NextResponse.json({ code: "WORLD_PAGE_LIMIT_INVALID" }, { status: 400, headers: NO_STORE });
  }
  const cursor = params.get("cursor");
  if (cursor !== null && !COLLECTION_ID_PATTERN.test(cursor)) {
    return NextResponse.json({ code: "WORLD_PAGE_CURSOR_INVALID" }, { status: 400, headers: NO_STORE });
  }

  if (binding.bound) {
    /*
      Bound: the list is the bound collection alone, built from the resolved active row rather
      than filtered out of a workspace page, so no other collection is ever read for it. The
      cursor keeps its meaning -- a cursor at or past the collection is an empty last page -- and
      a collection with no active World here has nothing to narrow to.
    */
    const snapshot = await resolveBoundSnapshot(binding, auth.principal.workspaceKey);
    if (!snapshot.ok) return NextResponse.json({ code: snapshot.code }, { status: snapshot.status, headers: NO_STORE });
    const world = snapshot.world;
    const scopeRefusal = await memberCollectionScopeRefusal(auth.principal, world.collectionId, world.manifestDigest);
    if (scopeRefusal) return NextResponse.json({ code: scopeRefusal.code }, { status: scopeRefusal.status, headers: NO_STORE });
    const collections = cursor === null || world.collectionId > cursor
      ? [{ collectionId: world.collectionId, manifestDigest: world.manifestDigest, revision: world.revision, updatedAt: world.updatedAt }]
      : [];
    const released = await releaseConsumerContext({
      request, principal: auth.principal, scope: "collections:read", bound: binding, snapshot,
      served: snapshotOf(world),
    });
    if (!released.ok) return NextResponse.json({ code: released.code }, { status: released.status, headers: NO_STORE });
    // Bound: the warning without another collection's id.
    const notices = await supersessionNotices(auth.principal, collections, { nameSuccessor: false });
    return NextResponse.json(
      { code: "COLLECTIONS_LISTED", collections: collections.map((row) => ({ ...row, ...notices.get(row.collectionId) })),
        page: { limit, cursor: cursor ?? null, nextCursor: null } },
      { headers: { ...released.headers } },
    );
  }

  const member = auth.principal.workspaceRole !== "owner" && auth.principal.workspaceRole !== "admin";
  const listed = member
    ? await memberPage(auth.principal, limit, cursor)
    : await listFoundationActiveWorlds(auth.principal.workspaceKey, { limit, cursor });
  if (!listed.ok) {
    return NextResponse.json(
      { code: listed.code },
      { status: "status" in listed && typeof listed.status === "number" ? listed.status : storeStatus(listed.code), headers: NO_STORE },
    );
  }
  const labelled = await withLabels(auth.principal, listed.worlds, params.get("keywords") === "true",
    subjectTerms((params.get("match") ?? "").slice(0, 500)).slice(0, MATCH_WORDS_MAX));
  // supersededBy / freshnessWarning, only on the rows that have something to say.
  const notices = await supersessionNotices(auth.principal, listed.worlds, { nameSuccessor: true });
  return NextResponse.json(
    {
      code: "COLLECTIONS_LISTED",
      collections: labelled.map((row) => ({ ...row, ...notices.get(row.collectionId) })),
      // `null` means this was the last page. A cursor is the last collection id on this page,
      // passed straight back as `?cursor=` -- no opaque offset, nothing to decode.
      page: { limit, cursor: cursor ?? null, nextCursor: listed.nextCursor },
    },
    { headers: NO_STORE },
  );
}
