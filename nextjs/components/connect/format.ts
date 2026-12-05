/*
  Number, size and time formatting for the connect screens. Locale-aware, no lookbehind, no dependency. Sizes are decimal
  (1 GB = 1,000,000,000 bytes), the unit the envelope editor uses, so a limit and its usage are read in the same unit.
*/
import type { ConnectLocale } from "@/lib/connect/consent-locale";

const tag = (locale: ConnectLocale) => (locale === "ko" ? "ko-KR" : "en-US");

export const formatNumber = (locale: ConnectLocale, value: number): string => new Intl.NumberFormat(tag(locale)).format(value);

export function formatBytes(locale: ConnectLocale, bytes: number): string {
  const units: readonly [number, string][] = [[1e9, "GB"], [1e6, "MB"], [1e3, "KB"]];
  for (const [size, unit] of units) {
    if (bytes >= size) return `${new Intl.NumberFormat(tag(locale), { maximumFractionDigits: size === 1e9 ? 2 : 1 }).format(bytes / size)} ${unit}`;
  }
  return `${formatNumber(locale, bytes)} B`;
}

export const formatDate = (locale: ConnectLocale, iso: string): string => {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? "" : new Intl.DateTimeFormat(tag(locale), { dateStyle: "medium" }).format(new Date(time));
};

export const formatDateTime = (locale: ConnectLocale, iso: string): string => {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? "" : new Intl.DateTimeFormat(tag(locale), { dateStyle: "medium", timeStyle: "short" }).format(new Date(time));
};

/** Whole US cents as dollars. The quote carries cents so no float is summed; this only prints one. */
export const formatUsdCents = (locale: ConnectLocale, cents: number): string =>
  new Intl.NumberFormat(tag(locale), { style: "currency", currency: "USD" }).format(cents / 100);
