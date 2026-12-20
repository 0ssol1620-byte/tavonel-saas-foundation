import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NOT_FOUND_METADATA } from "./not-found-metadata";
import { metadata as customersMetadata } from "../app/customers/page";
import { metadata as experimentsMetadata } from "../app/research/experiments/page";
import { metadata as film2Metadata } from "../app/film-2/page";
import { metadata as film3Metadata } from "../app/film-3/page";
import { metadata as film4Metadata } from "../app/film-4/page";

// Imported at collect time: these route modules pull their page trees and take longer than a test timeout.
const { generateMetadata: docsMetadata } = await import("../app/docs/[section]/page");
const { generateMetadata: solutionsMetadata } = await import("../app/solutions/[slug]/page");
const { generateMetadata: cookbooksMetadata } = await import("../app/cookbooks/[slug]/page");

/*
  A route-level 404 whose segment declares no metadata inherits the root layout's head: the
  homepage title, description, share card and `canonical: "/"`, served with a 404 status.
  `/customers` was fixed for this once; `/research/experiments`, `/film-2/3/4` and the unknown-slug
  branch of the three catch-all routes were not. These assertions read the heads as values so a
  future stub cannot silently go back to inheriting the homepage.
*/

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

function expectNotFoundHead(head: MetadataLike, label: string) {
  expect(head.alternates?.canonical, `${label} must not inherit the root canonical "/"`).toBeNull();
  expect(head.robots, `${label} must carry its own noindex`).toMatchObject({ index: false });
  expect(String(head.title), `${label} must carry the not-found title`).toMatch(/not found/i);
}

type MetadataLike = {
  title?: unknown;
  alternates?: { canonical?: unknown } | null;
  robots?: unknown;
};

describe("route-level 404 metadata", () => {
  it("declares the shared not-found head with no canonical and noindex", () => {
    expectNotFoundHead(NOT_FOUND_METADATA, "NOT_FOUND_METADATA");
  });

  it.each([
    ["/customers", customersMetadata],
    ["/research/experiments", experimentsMetadata],
    ["/film-2", film2Metadata],
    ["/film-3", film3Metadata],
    ["/film-4", film4Metadata],
  ])("%s declares the shared not-found head", (_route, head) => {
    expectNotFoundHead(head as MetadataLike, _route);
    expect(head).toEqual(NOT_FOUND_METADATA);
  });

  it("returns the not-found head for unknown docs, solutions and cookbooks slugs", async () => {
    const heads = [
      ["docs", await docsMetadata({ params: Promise.resolve({ section: "no-such-section" }) })],
      ["solutions", await solutionsMetadata({ params: Promise.resolve({ slug: "no-such-solution" }) })],
      ["cookbooks", await cookbooksMetadata({ params: Promise.resolve({ slug: "no-such-cookbook" }) })],
    ] as const;

    for (const [label, head] of heads) {
      expectNotFoundHead(head as MetadataLike, label);
      expect(head, `${label} must not return an empty head that inherits the root layout`).not.toEqual({});
    }
  });

  it("has no empty-object return left in the three catch-all generateMetadata functions", () => {
    for (const file of [
      "app/docs/[section]/page.tsx",
      "app/solutions/[slug]/page.tsx",
      "app/cookbooks/[slug]/page.tsx",
    ]) {
      expect(read(file), `${file} returns {} for an unknown slug`).not.toMatch(/if \(!\w+\) return \{\};/);
      expect(read(file), `${file} must return NOT_FOUND_METADATA for an unknown slug`).toMatch(
        /if \(!\w+\) return NOT_FOUND_METADATA;/,
      );
    }
  });
});
