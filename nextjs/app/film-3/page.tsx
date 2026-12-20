import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NOT_FOUND_METADATA } from "@/lib/not-found-metadata";

export const metadata: Metadata = NOT_FOUND_METADATA;

/** Intentionally unavailable. Kept only as a stable 404 for retired inbound URLs. */
export default function FilmThreePage() {
  notFound();
}
