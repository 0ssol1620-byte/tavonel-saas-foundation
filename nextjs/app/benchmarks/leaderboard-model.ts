import type { Judging, ResultRow } from "@/lib/e2e-results";

export const JUDGING_LABEL: Record<Judging, string> = {
  independent: "Independent judge",
  self: "Self-judged: reader's own model",
  rules: "Rule-graded, no model judge",
  retrieval: "Retrieval only, no judge",
};

export const figure = (row: ResultRow) => `${row.value.toFixed(row.places ?? 1)}%`;

export type LeaderboardBoard = {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly measure: string;
  readonly markTop: boolean;
  readonly rows: readonly ResultRow[];
};

export type Sort = { readonly key: "score" | "name"; readonly descending: boolean };

export function sortRows(rows: readonly ResultRow[], sort: Sort): ResultRow[] {
  const direction = sort.descending ? -1 : 1;
  return [...rows].sort((a, b) =>
    direction * (sort.key === "score" ? a.value - b.value : a.name.localeCompare(b.name, "en-US")));
}
