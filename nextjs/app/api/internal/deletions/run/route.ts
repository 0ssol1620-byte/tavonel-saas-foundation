import { NextResponse } from "next/server";
import {
  authorizeSyntheticCanary,
  deleteFoundationSourceObject,
  FOUNDATION_R2_BUCKET,
  inspectFoundationSourceObject,
  readR2SignerEnv,
} from "@/lib/r2-synthetic-canary";
import { closeSourceDeletionDerived, createSourceDeletionSweepStore } from "@/lib/source-deletion-store";
import { batchedInventoryEnabled } from "@/lib/source-deletion-inventory-batched";
import { runSourceDeletionSweep, runSourceDeletionSweepBurst } from "@/lib/source-deletion-sweeper";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const HEADERS = { "Cache-Control": "no-store" };

function authorized(request: Request): boolean {
  const configured = [process.env.FOUNDATION_WORKER_SECRET, process.env.CRON_SECRET]
    .map(value => value?.trim() ?? "")
    .filter(value => value.length >= 32);
  return configured.some(secret => authorizeSyntheticCanary(request.headers.get("authorization"), secret));
}

async function runOneDeletion(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ code: "DELETION_WORKER_NOT_AUTHORIZED" }, { status: 401, headers: HEADERS });
  }

  // Database-only and independent of R2, so an object under a storage lock never blocks it.
  const closure = await closeSourceDeletionDerived();
  const derived = closure.ok ? closure.status : closure.code;

  const signer = readR2SignerEnv();
  if (!signer || signer.bucket !== FOUNDATION_R2_BUCKET) {
    return NextResponse.json({ code: "SOURCE_DELETE_NOT_CONFIGURED", processed: 0, derived },
      { status: 503, headers: HEADERS });
  }
  // Off by default: one object per run, as ever. TAVONEL_SOURCE_DELETION_BATCHED=1 repeats that same
  // single-object sweep within the run's budget, so a source split into many parts is not a
  // days-long queue at one object per cron tick.
  const sweep = batchedInventoryEnabled() ? runSourceDeletionSweepBurst : runSourceDeletionSweep;
  const deletions = await sweep({
    limit: 1,
    store: createSourceDeletionSweepStore(),
    inspectObject: candidate => inspectFoundationSourceObject(
      signer, candidate.workspaceKey, candidate.objectKey),
    deleteObject: candidate => deleteFoundationSourceObject(
      signer, candidate.workspaceKey, candidate.objectKey),
  });

  // A recorded object-lock refusal is expected: the database fences that finished attempt and
  // defers the object for 24 hours (20260930011000); nothing was purged. Any other failure, or an unrecorded one, stays 503.
  const deferred = !deletions.ok && deletions.code === "SOURCE_DELETE_OBJECT_LOCKED" &&
    deletions.failureRecorded === true && closure.ok;
  return NextResponse.json(
    deletions.ok
      ? { code: closure.ok ? "OK" : closure.code, processed: deletions.receipts.length, derived }
      : { code: deletions.code, processed: deletions.receipts.length, failureRecorded: deletions.failureRecorded, derived,
          ...(deferred ? { deferred: true } : {}) },
    { status: (deletions.ok && closure.ok) || deferred ? 200 : 503, headers: HEADERS },
  );
}

export const GET = runOneDeletion;
export const POST = runOneDeletion;
