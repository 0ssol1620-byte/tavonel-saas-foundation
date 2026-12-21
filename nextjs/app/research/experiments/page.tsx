import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NOT_FOUND_METADATA } from "@/lib/not-found-metadata";

/*
  The 404 this route always serves carries its own head rather than inheriting the root layout's
  homepage title and `canonical: "/"` (see `lib/not-found-metadata.ts`).
*/
export const metadata: Metadata = NOT_FOUND_METADATA;

/** Intentionally unavailable. Kept only as a stable 404 for retired inbound URLs. */
export default function ExperimentsPage() {
  notFound();
}
