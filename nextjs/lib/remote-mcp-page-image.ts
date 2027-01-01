import { NextResponse } from "next/server";
import { renderPagePreviews } from "./ask-vision-pages";
import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { authorizeFoundationRequest } from "./developer-auth";
import { groupImmutableDocuments } from "./immutable-keys";
import { memberCollectionScopeRefusal } from "./member-source-scope";
import { getWorkspaceSanitizedPdf, listImmutableWorkspaceObjects } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { acquireWorkspaceOperation } from "./workspace-operation-guard";
import { loadWorldReadModel } from "./world-read-model";

/*
  The page images of an evidence card (lib/remote-mcp-ui.ts), behind TAVONEL_REMOTE_MCP_UI_PAGE_IMAGES.

  Not an HTTP route: only /api/mcp's in-process dispatcher calls it, so it adds no public URL, and a
  World-limited token passes the same grant guard as for the World's other reads. The caller names evidence
  rows of one World revision, never a document, a key or a page number: what is rendered is a page that
  revision cites, after the gates of GET /api/documents/{id}/source and of the World read.

  Every failure after authorization is an empty list: the card then draws its schematic.
*/

export const PAGE_IMAGES_MAX = 2;
export const PAGE_IMAGES_TIMEOUT_MS = 8_000;

export type PageImage = { sourceVersionId: string; page: number; dataUrl: string };

const NO_STORE = { "Cache-Control": "no-store" };
const answer = (images: PageImage[]) => NextResponse.json({ code: "OK", images }, { headers: NO_STORE });

async function render(workspaceKey: string, userId: string, worldId: string, digest: string, evidenceIds: Set<string>, signal: AbortSignal): Promise<PageImage[]> {
  const signer = readR2SignerEnv();
  if (!signer) return [];
  const loaded = await loadWorldReadModel(workspaceKey, worldId, digest);
  if (!loaded.ok || loaded.model.world.manifestDigest !== digest) return [];
  const pages = new Map<string, { documentId: string; versionKey: string; page: number }>();
  for (const id of evidenceIds) {
    const row = loaded.model.evidence.find((entry) => entry.id === id);
    if (row && row.page !== null) pages.set(`${row.sourceVersionId}:${row.page}`, { documentId: row.sourceId, versionKey: row.sourceVersionId, page: row.page });
    if (pages.size === PAGE_IMAGES_MAX) break;
  }
  if (!pages.size) return [];
  const listed = await listImmutableWorkspaceObjects(signer, workspaceKey);
  if (!listed.ok) return [];
  const documents = groupImmutableDocuments(workspaceKey, listed.objects);
  const wanted = [...pages.values()].flatMap((target) => {
    const key = documents.find((item) => item.documentId === target.documentId && item.versionKey === target.versionKey)?.sanitizedKey;
    return key ? [{ ...target, key }] : [];
  });
  if (!wanted.length || signal.aborted) return [];
  const documentIds = [...new Set(wanted.map((target) => target.documentId))];
  const allowed = async () => (await checkConnectorSourceAccessForViewer(workspaceKey, documentIds, userId)).ok;
  if (!(await allowed())) return [];
  // The same slot a source download takes: rendering reads the whole PDF.
  const lease = await acquireWorkspaceOperation("export", workspaceKey);
  if (!lease.ok || lease.replay) return [];
  try {
    const images: PageImage[] = [];
    for (const key of new Set(wanted.map((target) => target.key))) {
      if (signal.aborted) return [];
      const pdf = await getWorkspaceSanitizedPdf(signer, workspaceKey, key);
      if (!pdf.ok) continue;
      const onFile = wanted.filter((target) => target.key === key);
      const rendered = await renderPagePreviews(pdf.bytes, onFile.map((target) => target.page));
      onFile.forEach((target, index) => {
        const data = rendered[index];
        if (data) images.push({ sourceVersionId: target.versionKey, page: target.page, dataUrl: `data:image/jpeg;base64,${data}` });
      });
    }
    // Access may have been revoked while the page was rendered.
    return (await allowed()) ? images : [];
  } finally {
    await lease.release();
  }
}

/** GET /api/v1/world/{id}/page-images?manifest=sha256:…&evidence=id,id -- in-process only. */
export async function pageImagesResponse(request: Request, worldId: string): Promise<Response> {
  const auth = await authorizeFoundationRequest(request, "worlds:read", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  const search = new URL(request.url).searchParams;
  const digest = search.get("manifest") ?? "";
  const evidenceIds = new Set((search.get("evidence") ?? "").split(",").filter(Boolean).slice(0, 5));
  if (!/^sha256:[a-f0-9]{64}$/.test(digest) || !evidenceIds.size) return answer([]);
  if (await memberCollectionScopeRefusal(auth.principal, worldId, digest)) return answer([]);

  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Storage and rendering take no signal, so the deadline is also raced.
  const timedOut = new Promise<PageImage[]>((resolve) => {
    timer = setTimeout(() => { abort.abort(); resolve([]); }, PAGE_IMAGES_TIMEOUT_MS);
  });
  try {
    return answer(await Promise.race([
      render(auth.principal.workspaceKey, auth.principal.userId, worldId, digest, evidenceIds, abort.signal),
      timedOut,
    ]));
  } catch (error) {
    // The name only: a message may quote a key or document text.
    console.error(JSON.stringify({ event: "remote_mcp_page_image_failed", error: error instanceof Error ? error.name : "unknown" }));
    return answer([]);
  } finally {
    clearTimeout(timer);
  }
}
