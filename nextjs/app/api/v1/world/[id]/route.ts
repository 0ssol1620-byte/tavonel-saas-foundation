import { NextResponse } from "next/server";
import {
  CONSUMER_CONTEXT_REFUSALS,
  bindConsumerContext,
  releaseConsumerContext,
  resolveBoundSnapshot,
  worldModelSnapshot,
} from "@/lib/consumer-context-api";
import { memberCollectionScopeRefusal } from "@/lib/member-source-scope";
import { authorizeFoundationRequest } from "@/lib/developer-auth";
import { supersessionFields } from "@/lib/source-replacement-notice";
import { loadWorldReadModel } from "@/lib/world-read-model";
import { getFoundationActiveWorld } from "@/lib/world-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await authorizeFoundationRequest(request, "worlds:read", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  const { id } = await context.params;
  // A consumer context is bound to the principal just verified, before anything is read.
  const binding = bindConsumerContext(request.headers, auth.principal, { scope: "worlds:read", collectionId: id });
  if (!binding.ok) return NextResponse.json({ code: binding.code }, { status: binding.status, headers: NO_STORE });
  /*
    A specific version, when one is named.

    Comparing two versions means reading two, and the diff a reviewer sees before rolling back
    is the reason this parameter exists. Without it the endpoint answers with the active World,
    and only with the preferred candidate when nothing has been activated yet.
  */
  const requested = new URL(request.url).searchParams.get("manifest");
  if (requested !== null && !/^sha256:[a-f0-9]{64}$/.test(requested)) {
    return NextResponse.json({ code: "MANIFEST_DIGEST_INVALID" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  if (!binding.bound) {
    // The active World is the one list_worlds reports, so an unnamed read is that digest. Only a
    // collection with no active World falls back to the preferred candidate; a pointer that cannot
    // be read is an outage, never a reason to answer with some other candidate.
    let selected = requested ?? undefined;
    if (selected === undefined) {
      const active = await getFoundationActiveWorld(auth.principal.workspaceKey, id);
      if (active.ok) selected = active.world.manifestDigest;
      else if (active.code !== "ACTIVE_WORLD_NOT_FOUND") {
        return NextResponse.json({ code: active.code }, { status: active.code === "WORLD_ID_INVALID" ? 400 : 503, headers: NO_STORE });
      }
    }
    // A member reads this version only when every source behind it is in their scope (WO-C-T3).
    const scopeRefusal = await memberCollectionScopeRefusal(auth.principal, id, selected);
    if (scopeRefusal) return NextResponse.json({ code: scopeRefusal.code }, { status: scopeRefusal.status, headers: NO_STORE });
    const loaded = await loadWorldReadModel(auth.principal.workspaceKey, id, selected);
    if (!loaded.ok) return NextResponse.json({ code: loaded.code, bytes: loaded.bytes, bound: loaded.bound }, { status: loaded.status, headers: NO_STORE });
    const notice = await supersessionFields(auth.principal,
      { collectionId: id, manifestDigest: loaded.model.world.manifestDigest }, { nameSuccessor: true });
    return NextResponse.json({ code: "OK", model: loaded.model, ...notice }, { headers: NO_STORE });
  }

  // Bound: the World read is the resolved digest, never the preferred candidate. A named version
  // is that digest or a mismatch -- not a second way to read another World under this context.
  const snapshot = await resolveBoundSnapshot(binding, auth.principal.workspaceKey);
  if (!snapshot.ok) return NextResponse.json({ code: snapshot.code }, { status: snapshot.status, headers: NO_STORE });
  const digest = snapshot.resolved.snapshot.manifestDigest;
  if (requested !== null && requested !== digest) {
    return NextResponse.json(
      { code: "CONSUMER_CONTEXT_SNAPSHOT_MISMATCH" },
      { status: CONSUMER_CONTEXT_REFUSALS.CONSUMER_CONTEXT_SNAPSHOT_MISMATCH, headers: NO_STORE },
    );
  }
  const scopeRefusal = await memberCollectionScopeRefusal(auth.principal, id, digest);
  if (scopeRefusal) return NextResponse.json({ code: scopeRefusal.code }, { status: scopeRefusal.status, headers: NO_STORE });
  const loaded = await loadWorldReadModel(auth.principal.workspaceKey, id, digest);
  if (!loaded.ok) return NextResponse.json({ code: loaded.code, bytes: loaded.bytes, bound: loaded.bound }, { status: loaded.status, headers: NO_STORE });
  // Bound: the warning without another collection's id. Read before the release, which authorizes last.
  const notice = await supersessionFields(auth.principal, { collectionId: id, manifestDigest: digest }, { nameSuccessor: false });
  const released = await releaseConsumerContext({
    request, principal: auth.principal, scope: "worlds:read", bound: binding, snapshot,
    served: worldModelSnapshot(loaded.model),
  });
  if (!released.ok) return NextResponse.json({ code: released.code }, { status: released.status, headers: NO_STORE });
  return NextResponse.json({ code: "OK", model: loaded.model, ...notice }, { headers: { ...released.headers } });
}
