import type { FailureClass } from "../../../shared/uskcEnums";
import { failureClasses } from "../../../shared/uskcEnums";
import { retryBackoffDelay, type Env } from "./index";
import { extractObjectKey, parseQuarantineSourceKey, segmentManifestKey } from "./keys";
import { dispatchComputeSettlement } from "./settlement";

/**
 * The consumer of `foundation-quarantine-dead-letter`: a source whose message used up `max_retries`.
 *
 * It never reads the document again and never charges. It records `dead-letter.json` beside the
 * source, then closes the reservation through the settlement channel the worker already has, whose
 * reason code pages the operator (nextjs/lib/operations-alert-triggers.ts). What it closes it as
 * depends on what R2 already holds:
 *
 * - a recorded refusal (`cdr-reject.json`): the refusal is settled, as the main consumer would have;
 * - a finished read, or one already parked for an operator: `operator_review`, 0 credits;
 * - anything else: `released`, 0 credits.
 *
 * The admission is not marked rejected: running out of retries says nothing about the document.
 */
export const DEAD_LETTER_QUEUE = "foundation-quarantine-dead-letter";
export const DEAD_LETTER_REASON = "QUEUE_RETRIES_EXHAUSTED";
export const DEAD_LETTER_SCHEMA = "tavonel.dead_letter_receipt.v1";
const DEAD_LETTER_RETRY_FLOOR_S = 30;

/** The ledger's answers that no redelivery can change: there is nothing left to release. */
const NOTHING_TO_SETTLE = /\((COMPUTE_SETTLEMENT_CONFLICT|COMPUTE_SETTLEMENT_EXPIRED|COMPUTE_RESERVATION_NOT_FOUND)\)$/;

type Disposition = "refused" | "operator_review" | "released";

function log(fields: Record<string, unknown>) {
  console.error(JSON.stringify({ log: "dead_letter", ...fields }));
}

async function readRecord(bucket: R2Bucket, key: string): Promise<Record<string, unknown> | null> {
  const object = await bucket.get(key);
  if (!object || object.size > 16 * 1024) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(await object.arrayBuffer()));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Whether R2 holds a reading that must not be written off as never having happened. */
async function needsOperator(bucket: R2Bucket, workspaceId: string, documentId: string): Promise<boolean> {
  const prefix = `immutable/${workspaceId}/${workspaceId}/${documentId}/`;
  const listed = (await bucket.list({ prefix })) as { objects: Array<{ key: string }>; truncated?: boolean };
  // A listing that was cut short proves nothing about what it left out.
  if (listed.truncated) return true;
  const manifest = segmentManifestKey(workspaceId, documentId);
  for (const { key } of listed.objects) {
    if (key === manifest) return true;
    // A sanitized native text is a finished read: it has no ocr.json.
    if (key.endsWith("/sanitized.utf8")) return true;
    // A segmented source's ranges are never shown without the manifest, so their ocr.json alone is not a reading.
    if (key.endsWith("/ocr.json") && !key.startsWith(`${prefix}segments/`)) return true;
    // Unreadable or missing disposition counts as parked: only an explicit release is one.
    if (key.endsWith("/ocr-review.json") && (await readRecord(bucket, key))?.billingDisposition !== "released") return true;
  }
  return false;
}

async function closeDeadLetter(env: Env, sourceKey: string, attempts: number, fetcher: typeof fetch, now: () => Date) {
  const { workspaceId, documentId } = parseQuarantineSourceKey(sourceKey)!;
  const bucket = env.FOUNDATION_QUARANTINE;
  const directory = sourceKey.slice(0, -"source".length);
  const present = new Set((await bucket.list({ prefix: directory })).objects.map(object => object.key));

  let disposition: Disposition = "released";
  let failureClass: FailureClass | undefined;
  if (present.has(`${directory}cdr-reject.json`)) {
    const recorded = (await readRecord(bucket, `${directory}cdr-reject.json`))?.reasonCode;
    failureClass = failureClasses.find(value => value === recorded);
    disposition = failureClass ? "refused" : "operator_review";
  } else if (await needsOperator(bucket, workspaceId, documentId)) {
    disposition = "operator_review";
  }

  // Before the settlement, so the failure is on record even if the settlement never gets through.
  // Not for a deleted source: nothing may be written back under a document that is gone.
  if (present.has(sourceKey)) {
    await bucket.put(`${directory}dead-letter.json`, JSON.stringify({
      schemaVersion: DEAD_LETTER_SCHEMA, sourceKey, reasonCode: DEAD_LETTER_REASON, disposition,
      attempts, occurredAt: now().toISOString(),
    }), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { stage: "dead_letter" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
  }
  log({ outcome: "recorded", disposition, workspaceId, documentId });

  await dispatchComputeSettlement(
    env,
    sourceKey,
    disposition === "operator_review" ? "operator_review" : "released",
    0,
    disposition === "refused" ? "CDR_PERMANENT_REJECT" : DEAD_LETTER_REASON,
    fetcher,
    undefined,
    undefined,
    // No page count: nothing is charged from here.
    disposition === "refused" ? { failureClass }
      : disposition === "operator_review" ? { meter: { pages: null } } : {},
  );
}

export async function handleDeadLetterQueue(
  batch: MessageBatch<unknown>, env: Env, fetcher: typeof fetch = fetch, now: () => Date = () => new Date(),
): Promise<void> {
  for (const message of batch.messages) {
    const sourceKey = extractObjectKey(message.body);
    if (!sourceKey || !parseQuarantineSourceKey(sourceKey)) {
      // Not a customer source (a shadow-leg continuation, a stray object): no reservation, nobody to tell.
      log({ outcome: "ignored" });
      message.ack();
      continue;
    }
    try {
      await closeDeadLetter(env, sourceKey, message.attempts, fetcher, now);
      message.ack();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      if (NOTHING_TO_SETTLE.test(reason)) {
        log({ outcome: "already_terminal", reason });
        message.ack();
        continue;
      }
      log({ outcome: "retry", attempts: message.attempts, reason });
      message.retry({ delaySeconds: retryBackoffDelay(message.attempts, DEAD_LETTER_RETRY_FLOOR_S) });
    }
  }
}
