import { NextResponse } from "next/server";
import { authorizeFoundationProduct } from "@/lib/billing-product-access";
import { checkConnectorSourceAccessForViewer } from "@/lib/connector-source-access";
import { admitsDerivedCustomerData, DERIVED_DATA_REFUSED } from "@/lib/derived-data-admission";
import { resolveActingWorkspace, revalidateActingWorkspace } from "@/lib/acting-workspace";
import { getRequestUser } from "@/lib/foundation-pilot";
import { DOCUMENT_ID_PATTERN, groupImmutableDocuments, selectCurrentDocumentVersions } from "@/lib/immutable-keys";
import { presignWorkspaceProgressGet } from "@/lib/r2-presign";
import { listImmutableWorkspaceObjects } from "@/lib/r2-objects";
import { readR2SignerEnv } from "@/lib/r2-synthetic-canary";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Long enough to poll a read to its end, short enough that a leaked URL is worth little. */
const READ_CAPABILITY_SECONDS = 120;

/**
 * A capability to read one document's progress object -- not the progress itself.
 *
 * This endpoint returns a short-lived URL and the selected immutable source identity, never the
 * progress object or PDF bytes. The browser fetches progress directly from the bucket, while the
 * separately authorized source route serves the exact sanitized PDF version when a preview is
 * needed. This server only decides which version the caller may observe.
 *
 * `readUrl` is null until the progress object is in the listing, so nobody is handed a URL that
 * answers NoSuchKey. `stage` comes from the same listing: awaiting_ocr, reading, read or
 * operator_review.
 *
 * The decision has three parts and all three are required: the caller is signed in, the pilot and
 * product gates admit them, and the key belongs to a document that is genuinely in their own
 * workspace listing. The signer then refuses anything that is not a progress object inside that
 * workspace prefix, so even a mistake here cannot widen what the URL reaches.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await getRequestUser(request);
  if (!user) {
    return NextResponse.json({ code: "AUTH_REQUIRED" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  const { id } = await context.params;
  if (!DOCUMENT_ID_PATTERN.test(id)) {
    return NextResponse.json({ code: "UNQUALIFIED_DOCUMENT" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const access = await resolveActingWorkspace(request, user);
  if (!access.ok) return NextResponse.json({ code: access.code }, { status: access.status, headers: { "Cache-Control": "no-store" } });
  const { membership } = access;
  const productAccess = await authorizeFoundationProduct(membership.workspaceId, user.id, "observer");
  if (!productAccess.ok) return NextResponse.json({ code: productAccess.code }, { status: productAccess.status, headers: { "Cache-Control": "no-store" } });
  const signer = readR2SignerEnv();
  if (!signer) {
    return NextResponse.json({ code: "SIGNER_NOT_CONFIGURED" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const listed = await listImmutableWorkspaceObjects(signer, membership.workspaceId);
  if (!listed.ok) {
    return NextResponse.json({ code: listed.code }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  // The key is derived from the workspace's own listing, never from anything the caller sent.
  const selected = selectCurrentDocumentVersions(groupImmutableDocuments(membership.workspaceId, listed.objects)
    .filter((item) => item.documentId === id));
  if (selected.ambiguousDocumentIds.includes(id)) {
    return NextResponse.json({ code: "SOURCE_VERSION_AMBIGUOUS" }, { status: 409, headers: { "Cache-Control": "no-store" } });
  }
  const match = selected.documents.find(
    (item) => item.documentId === id && item.sanitizedKey,
  );
  if (!match?.sanitizedKey) {
    return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const sourceAccess = await checkConnectorSourceAccessForViewer(membership.workspaceId, [id], user.id);
  if (!sourceAccess.ok) return NextResponse.json({ code: sourceAccess.code }, {
    status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503,
    headers: { "Cache-Control": "no-store" },
  });
  const currentUser = await getRequestUser(request);
  if (!currentUser || currentUser.id !== user.id) {
    return NextResponse.json({ code: "AUTH_REQUIRED" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  const currentWorkspace = await revalidateActingWorkspace(request, currentUser, membership);
  if (!currentWorkspace.ok) {
    return NextResponse.json({ code: currentWorkspace.code }, { status: currentWorkspace.status, headers: { "Cache-Control": "no-store" } });
  }
  const currentProductAccess = await authorizeFoundationProduct(membership.workspaceId, user.id, "observer");
  if (!currentProductAccess.ok) return NextResponse.json({ code: currentProductAccess.code }, {
    status: currentProductAccess.status,
    headers: { "Cache-Control": "no-store" },
  });
  // ocr-progress.json carries OCR-extracted text (pages[].boxes[].text); it is derived data.
  // The separately authorized original-source route stays open on refusal.
  if (!await admitsDerivedCustomerData(membership.workspaceId, [id])) {
    return NextResponse.json({ code: DERIVED_DATA_REFUSED }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const directory = match.sanitizedKey.slice(0, -"/sanitized.pdf".length);
  const progressKey = `${directory}/ocr-progress.json`;
  const keys = new Set(listed.objects.map((object) => object.key));
  const stage = keys.has(`${directory}/ocr.json`) ? "read"
    : keys.has(`${directory}/ocr-review.json`) ? "operator_review"
      : keys.has(progressKey) ? "reading" : "awaiting_ocr";
  const signed = presignWorkspaceProgressGet(signer, {
    workspaceId: membership.workspaceId,
    key: progressKey,
    expiresInSeconds: READ_CAPABILITY_SECONDS,
  });
  if (!signed.ok) {
    return NextResponse.json({ code: signed.code }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json(
    {
      code: "OK",
      documentId: id,
      versionKey: match.versionKey,
      sourceImmutableKey: match.sanitizedKey,
      // OCR's input digest is over the sanitized PDF. The immutable version key is the CDR
      // output digest, not the original upload digest. Only a full digest can be compared.
      sourceSha256: /^[a-f0-9]{64}$/i.test(match.versionKey) ? `sha256:${match.versionKey.toLowerCase()}` : null,
      stage,
      readUrl: keys.has(progressKey) ? signed.readUrl : null,
      expiresInSeconds: READ_CAPABILITY_SECONDS,
      // Said plainly, because the object is mutable and the rest of this workspace is not.
      note: "Progress is a live view, not evidence. ocr.json remains the immutable record.",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
