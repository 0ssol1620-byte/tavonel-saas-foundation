/*
  The data shape every picture in this folder reads. A figure is either measured, with the place it
  was read from, or it says why there is none. Nothing here has a default value, so a figure that was
  never run cannot turn into a point or a bar.
*/

export interface Source {
  readonly label: string;
  readonly href?: string;
}

export type Measure =
  | { readonly status: "measured"; readonly value: number; readonly source: Source; readonly detail?: string }
  | { readonly status: "not-run" }
  | { readonly status: "not-measured" };

/** Who produced a system's figures. It sets the mark style and the label beside the name. */
export type Origin = "ours" | "published";

export const ORIGIN_LABEL: Readonly<Record<Origin, string>> = {
  ours: "Our research run",
  published: "Published by others · not a like-for-like run",
};

export const MISSING_LABEL = { "not-run": "Not run", "not-measured": "Not measured" } as const;

export const NOT_MEASURED: Measure = { status: "not-measured" };

/** The figure, or a thrown error: a value off its scale is a data mistake and must not be drawn clipped. */
export function measured(measure: Measure, min: number, max: number, what: string): number | null {
  if (measure.status !== "measured") return null;
  if (!Number.isFinite(measure.value) || measure.value < min || measure.value > max) {
    throw new RangeError(`${what}: ${measure.value} is outside ${min} to ${max}`);
  }
  return measure.value;
}
