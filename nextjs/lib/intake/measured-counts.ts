import type { PageCountResult } from "../page-count";

/*
  Page counts are facts about one file, so they are kept against that file (the File object itself)
  and never against a position in a list. A position moves the moment a row is removed or skipped;
  a count that stays at index 1 then describes some other file. Everything that needs "the counts"
  as a list derives it from the files as they stand, and gets nothing until every file has one.
*/

export type MeasuredCounts<K> = ReadonlyMap<K, PageCountResult>;

/** One count per file, in file order; null while any file has none. An empty selection is a finished count of nothing. */
export function countsInOrder<K>(files: readonly K[], measured: MeasuredCounts<K>): PageCountResult[] | null {
  const counts: PageCountResult[] = [];
  for (const file of files) {
    const count = measured.get(file);
    if (count === undefined) return null;
    counts.push(count);
  }
  return counts;
}

/** The files that still need measuring. */
export function unmeasured<K>(files: readonly K[], measured: MeasuredCounts<K>): K[] {
  return files.filter((file) => !measured.has(file));
}

/** The map without the files whose reader failed, so measuring them again is a retry. */
export function withoutReaderFailures<K>(measured: MeasuredCounts<K>): Map<K, PageCountResult> {
  const next = new Map(measured);
  for (const [file, count] of measured) if (count.pages === null && count.reason === "PAGE_READER_UNAVAILABLE") next.delete(file);
  return next;
}
