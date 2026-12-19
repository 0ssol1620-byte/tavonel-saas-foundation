





import "@/app/tavonel-public.css";
import "@/app/tavonel-trust.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
// The Hangul splits of Wanted Sans Variable are route-scoped since 2026-12-08: this route draws a
// Hangul glyph, so it imports the sheet globals.css no longer does.
import "@/app/wanted-sans-korean.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import Link from "next/link";
import type { Route } from "next";
import { ChangelogList } from "@/components/changelog-list";
import { changelogEntries } from "@/lib/changelog";
import { PublicPageShell } from "@/components/public-page-shell";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";

export const viewport = routeViewport("/changelog");

export const metadata: Metadata = {
  title: "Changelog: what changed in TAVONEL and where — TAVONEL",
  description: "What changed in TAVONEL, grouped as added, improved and fixed, with the surface each change touched and any breaking change called out. Also served as a feed.",
  alternates: { canonical: "/changelog", types: { "application/atom+xml": "/changelog/feed.xml" } },
  openGraph: { url: "/changelog", type: "website", siteName: "TAVONEL" },
};

/*
  Masterplan 13.3's complaint about this page was not its length. It was that both entries were
  written from the inside -- "changed the landing page to five scenes" is a record of what we
  did, and a changelog is a record of what someone else can now do, or must now change.

  What that asks for is structure: Added, Improved and Fixed, the surface an entry touched, a
  version where one was released, a permalink, a filter, a feed, and a breaking change called a
  breaking change with the migration beside it. All of that comes from `lib/changelog.ts`, so an
  entry cannot reach the page and miss the feed.
*/

export default function ChangelogPage() {
  return <PublicPageShell template="T3" path="/changelog"><BreadcrumbJsonLd trail={[{ name: "Changelog", path: "/changelog" }]} /><section className="scene doc"><div className="shell"><div className="body">
    <div className="stack">
      <h1 className="document-title">What changed, without the noise.</h1>
      {/*
        BA-108. The feed link moved out of the lede and into the action row below, because
        subscribing is an action and this page had none: it ended at `<ChangelogList />` with
        nothing offered to a reader who had just read what changed.
      */}
      <p className="fine">
        Grouped as added, improved and fixed, with the surface each change touched. Breaking
        changes carry the migration beside them.
      </p>
    </div>
    {/*
      The action row lives inside the same stack as the list, not in a third one: `.body` carries
      the two-column contract `e2e/public-layout-balance.spec.ts` measures, and a third direct
      child breaks the grid on every long-form page that shares this shell.
    */}
    <div className="stack">
      <ChangelogList entries={changelogEntries()} />
      <div className="actions">
        <a className="btn" href="/changelog/feed.xml">Subscribe to the Atom feed</a>
        <Link className="btn ghost" href={"/docs/errors" as Route}>Read the API contract</Link>
      </div>
    </div>
  </div></div></section></PublicPageShell>;
}
