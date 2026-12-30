import { NextResponse } from "next/server";
import { authorizeFoundationProduct } from "@/lib/billing-product-access";
import { resolveActingWorkspace, revalidateActingWorkspace } from "@/lib/acting-workspace";
import { getRequestUser } from "@/lib/foundation-pilot";
import { DOCUMENT_ID_PATTERN, groupImmutableDocuments, selectCurrentDocumentVersions } from "@/lib/immutable-keys";
import { getWorkspaceSanitizedPdf, getWorkspaceSanitizedText, listImmutableWorkspaceObjects } from "@/lib/r2-objects";
import { readR2SignerEnv } from "@/lib/r2-synthetic-canary";
import { checkConnectorSourceAccessForViewer } from "@/lib/connector-source-access";
import { acquireWorkspaceOperation } from "@/lib/workspace-operation-guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const maxDuration = 30;

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await getRequestUser(request);
  if (!user) return NextResponse.json({ code: "AUTH_REQUIRED" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  const { id } = await context.params;
  if (!DOCUMENT_ID_PATTERN.test(id)) return NextResponse.json({ code: "UNQUALIFIED_DOCUMENT" }, { status: 400 });
  const access = await resolveActingWorkspace(request, user);
  if (!access.ok) return NextResponse.json({ code: access.code }, { status: access.status, headers: { "Cache-Control": "no-store" } });
  const productAccess = await authorizeFoundationProduct(access.membership.workspaceId, user.id, "observer");
  if (!productAccess.ok) return NextResponse.json({ code: productAccess.code }, { status: productAccess.status });
  const signer = readR2SignerEnv();
  if (!signer) return NextResponse.json({ code: "SIGNER_NOT_CONFIGURED" }, { status: 503 });
  const listed = await listImmutableWorkspaceObjects(signer, access.membership.workspaceId);
  if (!listed.ok) return NextResponse.json({ code: listed.code }, { status: 503 });
  const version = new URL(request.url).searchParams.get("version");
  const candidates = groupImmutableDocuments(access.membership.workspaceId, listed.objects)
    .filter((item) => item.documentId === id && (item.sanitizedKey || item.nativeText));
  const selected = selectCurrentDocumentVersions(candidates);
  if (!version && selected.ambiguousDocumentIds.includes(id)) {
    return NextResponse.json({ code: "SOURCE_VERSION_AMBIGUOUS" }, { status: 409, headers: { "Cache-Control": "no-store" } });
  }
  const match = (version ? candidates.find((item) => item.versionKey === version) : selected.documents[0]) ?? null;
  const textKey = match?.nativeText?.key ?? null;
  if (!match || !(match.sanitizedKey || textKey)) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404 });
  const sourceAccess = await checkConnectorSourceAccessForViewer(access.membership.workspaceId, [id], user.id);
  if (!sourceAccess.ok) return NextResponse.json({ code: sourceAccess.code }, {
    status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503,
    headers: { "Cache-Control": "no-store" },
  });
  // A native text source has no PDF and is served as plain text; `format` names which one is asked for.
  const format = textKey ? "text" : "pdf";
  if (new URL(request.url).searchParams.get("format") !== format) {
    const readUrl = `/api/documents/${encodeURIComponent(id)}/source?version=${encodeURIComponent(match.versionKey)}&format=${format}`;
    return NextResponse.json({ code: "OK", documentId: id, versionKey: match.versionKey, readUrl, requiresAuthorization: true,
      ...(textKey ? { format } : {}) }, { headers: { "Cache-Control": "no-store" } });
  }
  const lease = await acquireWorkspaceOperation("export", access.membership.workspaceId);
  if (!lease.ok) return NextResponse.json({ code: lease.code }, {
    status: lease.status, headers: { "Cache-Control": "no-store", "Retry-After": "10" },
  });
  let streaming = false;
  let releasePromise: Promise<void> | null = null;
  const release = () => releasePromise ??= lease.replay ? Promise.resolve() : lease.release();
  try {
    const source = textKey
      ? await getWorkspaceSanitizedText(signer, access.membership.workspaceId, textKey)
      : await getWorkspaceSanitizedPdf(signer, access.membership.workspaceId, match.sanitizedKey!);
    if (!source.ok) return NextResponse.json({ code: source.code }, { status: 503, headers: { "Cache-Control": "no-store" } });
    const currentUser = await getRequestUser(request);
    if (!currentUser || currentUser.id !== user.id) return NextResponse.json({ code: "AUTH_REQUIRED" }, { status: 401 });
    const currentWorkspace = await revalidateActingWorkspace(request, currentUser, access.membership);
    if (!currentWorkspace.ok) {
      return NextResponse.json({ code: currentWorkspace.code }, { status: currentWorkspace.status, headers: { "Cache-Control": "no-store" } });
    }
    const currentAccess = await authorizeFoundationProduct(access.membership.workspaceId, user.id, "observer");
    if (!currentAccess.ok) return NextResponse.json({ code: currentAccess.code }, { status: currentAccess.status });
      const currentSource = await checkConnectorSourceAccessForViewer(access.membership.workspaceId, [id], user.id);
    if (!currentSource.ok) return NextResponse.json({ code: currentSource.code }, {
      status: currentSource.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503, headers: { "Cache-Control": "no-store" },
    });
    // Streaming avoids the platform's buffered-response ceiling. Digest and authorization
    // checks above finish before any byte is released. Pull honors downstream backpressure.
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset >= source.bytes.byteLength) { await release(); controller.close(); return; }
        const end = Math.min(offset + 64 * 1024, source.bytes.byteLength);
        controller.enqueue(source.bytes.subarray(offset, end));
        offset = end;
      },
      async cancel() { offset = source.bytes.byteLength; await release(); },
    });
    const response = new Response(body, { headers: { "Content-Type": textKey ? "text/plain; charset=utf-8" : "application/pdf",
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" } });
    streaming = true;
    return response;
  } finally {
    if (!streaming) await release();
  }
}
