import type { Settled } from "./concurrent";
import type { PageCountResult } from "./page-count";

/*
  The files of a batch that produced no source, kept so they can be sent again from the same screen.

  A batch upload reports what failed and then forgets it: the rows on the board say a file did not
  arrive, and the browser still holds every `File` the person chose -- but the only control that
  re-sends one is the file picker, which asks a person to find the same file on disk a second time.
  For a dropped connection on the fourth of nine scans that is the difference between a retry and
  starting over.

  So the files that ended without a document are remembered while the page is open, and the same
  list is offered back as one action. Nothing is stored, hashed or uploaded by keeping them: a
  `File` is a handle the browser already has.

  What this deliberately does not do:

    - It does not decide why a file failed. A ceiling refusal and a dropped transfer are both "no
      document", and both are re-sent by the same button. The reasons are stated beside it, in the
      batch summary, so a refusal that cannot change is not hidden behind a retry that cannot help.
    - It does not cover the whole-set approval lineage (`INTAKE_APPROVAL_ROLLOUT_ENABLED`), which
      reconciles an uncertain attempt against the server's record of it instead of re-sending
      bytes; that path says to reselect the same files and is left alone here.
*/

export type RetrySet = {
  /** The files that ended without a document id, in the order they were chosen. */
  files: File[];
  /** Page counts aligned with `files`, or null when the batch was measured without them. */
  measured: (PageCountResult | null)[] | null;
};

/** The name a person chose the file by -- its path inside a dropped folder when it has one. */
export function uploadDisplayName(file: File): string {
  return (file as File & { tavonelRelativePath?: string }).tavonelRelativePath || file.name;
}

/**
 * The files worth offering again, or null when every file in the batch produced a source.
 *
 * `settled` is `runBounded`'s result for the same batch: a task that threw has no value, and a task
 * that refused returns null, so both are captured by "no document id". A missing entry (a batch
 * that ended early) is treated the same way, because a file nobody reported on was not uploaded.
 */
export function pendingRetries(
  files: readonly File[],
  settled: readonly Settled<string | null>[],
  measured: readonly (PageCountResult | null)[] | null,
): RetrySet | null {
  const retryFiles: File[] = [];
  const measuredKept: (PageCountResult | null)[] = [];
  files.forEach((file, index) => {
    const result = settled[index];
    if (result?.ok && result.value) return;
    retryFiles.push(file);
    measuredKept.push(measured?.[index] ?? null);
  });
  if (retryFiles.length === 0) return null;
  return { files: retryFiles, measured: measured ? measuredKept : null };
}

/** Names shown in a summary line before it becomes a count. */
const NAMES_SHOWN = 3;

/**
 * The half of a batch summary that says which files did not arrive.
 *
 * The reason is reported separately and deduplicated (twenty files over one ceiling is one fact);
 * this is the other half, which the summary never carried -- so "2 did not upload" named neither.
 */
export function retrySentence(set: RetrySet): string {
  const names = set.files.map(uploadDisplayName);
  const shown = names.slice(0, NAMES_SHOWN).join(", ");
  const rest = names.length - NAMES_SHOWN;
  const listed = rest > 0 ? `${shown} and ${rest} more` : shown;
  return names.length === 1 ? `${listed} did not upload.` : `${names.length} files did not upload: ${listed}.`;
}

/** What the retry control promises, beside the button that does it. */
export function retryPromptSentence(set: RetrySet): string {
  return set.files.length === 1
    ? "Only this file is sent again; files that already arrived are not uploaded twice."
    : `Only these ${set.files.length} files are sent again; files that already arrived are not uploaded twice.`;
}
