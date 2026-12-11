/*
  Route provenance: the one place a visual's provenance line, its asset class and its render-time
  invariants are decided. components/v34/ui/proof-surface.tsx renders what this computes.

  SERVER-ONLY, like lib/v34/public-corpus.ts (which it reads): a client component must not import it.

  Every number in the line is derived from the public corpus; nothing is typed here. The label a
  synthetic surface carries is the same words components/sample-world-frame.tsx draws, pinned equal
  by lib/v34/proof-surface.test.ts, so the rule that file states ("a synthetic sample must not
  travel as customer evidence") now covers every visual, not one frame.
*/
import { PUBLIC_CORPUS_SHA256, PUBLIC_CORPUS_STATS } from "./public-corpus";

/** The six classes a visual asset may be. A seventh needs a decision, not a string. */
export const ASSET_CLASSES = ["compiled-proof", "source-evidence", "recorded-demo", "synthetic-sample", "brand-asset", "decorative"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

/** Whose material it is. NIST, NASA and Apple filings are public data sources, never customers. */
export type SourceOrigin = "public-source" | "customer";

export type ProofSource = {
  /** The sample World the surface is drawn from. */
  readonly world: string;
  /** sha256 (64 lowercase hex) of the artifact the surface was built from. Required: a missing digest is a type error. */
  readonly digest: string;
  readonly origin: SourceOrigin;
};

/**
 * Where a source-evidence surface points: a source, a 1-based page and a box in per mille of that page.
 * `coordinateSpace` names what the box is measured against, so it cannot be read as pixels or points.
 * It says nothing about page rotation or CropBox: the committed renders and their manifest carry neither.
 */
export type EvidenceLocator = {
  readonly source: string;
  readonly page: number;
  readonly bbox1000: readonly [number, number, number, number];
  readonly coordinateSpace: "bbox1000";
};

/** A real verification artifact. Without one a surface is not verified, whatever digest it carries. */
export type Verification = { readonly artifactDigest: string; readonly verifier: string };

export const PUBLIC_WORLD = "public-reference-corpus";
export const SYNTHETIC_LABEL = "PUBLIC SAMPLE · SYNTHETIC DATA";

export const PUBLIC_WORLD_SOURCE: ProofSource = Object.freeze({ world: PUBLIC_WORLD, digest: PUBLIC_CORPUS_SHA256, origin: "public-source" });

const SHA256_HEX = /^[0-9a-f]{64}$/;
export const isSha256Hex = (value: unknown): value is string => typeof value === "string" && SHA256_HEX.test(value);

const count = (n: number) => n.toLocaleString("en-US");
let stats: ReturnType<typeof PUBLIC_CORPUS_STATS> | null = null;

/** "31 public sources · 567 records · 1,513 relations · hash d630a531", computed from the corpus on disk. */
export function provenanceLine(source: ProofSource): string {
  if (!isSha256Hex(source.digest)) throw new Error("provenance_digest_invalid");
  const hash = `hash ${source.digest.slice(0, 8)}`;
  if (source.world === PUBLIC_WORLD) {
    if (source.digest !== PUBLIC_CORPUS_SHA256) throw new Error("provenance_digest_not_the_public_corpus");
    stats ??= PUBLIC_CORPUS_STATS();
    return `${count(stats.sources.total)} public sources · ${count(stats.records)} records · ${count(stats.relations)} relations · ${hash}`;
  }
  return `${source.origin === "customer" ? "customer source" : "public source"} · ${source.world} · ${hash}`;
}

/* ---- render scan: what the crawl and the synthetic-label rule read out of server-rendered markup ---- */

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const VISUAL = new Set(["svg", "img", "video", "canvas"]);

export type RenderedVisual = { tag: string; /** Inside a data-proof-surface element. */ governed: boolean; /** Nearest data-provenance-digest at or above it. */ digest: string | null };
export type RenderScan = {
  visuals: RenderedVisual[];
  /** Elements carrying data-synthetic="true" whose own content has no SYNTHETIC_LABEL. */
  unlabelledSynthetic: number;
  syntheticFrames: number;
};

type Open = { tag: string; proofSurface: boolean; digest: string | null; synthetic: boolean; innerStart: number };
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

export function scanRender(html: string): RenderScan {
  const stack: Open[] = [];
  const out: RenderScan = { visuals: [], unlabelledSynthetic: 0, syntheticFrames: 0 };
  for (const m of html.matchAll(TOKEN)) {
    if (m[2] === undefined) continue; // a comment
    const tag = m[2].toLowerCase();
    if (m[1] === "/") {
      const at = stack.map((o) => o.tag).lastIndexOf(tag);
      if (at === -1) continue;
      for (const closed of stack.splice(at)) {
        if (!closed.synthetic) continue;
        out.syntheticFrames += 1;
        if (!html.slice(closed.innerStart, m.index).includes(SYNTHETIC_LABEL)) out.unlabelledSynthetic += 1;
      }
      continue;
    }
    const attrs = new Map<string, string>();
    for (const a of m[3]!.matchAll(/([:\w-]+)(?:="([^"]*)")?/g)) attrs.set(a[1]!, a[2] ?? "");
    const parent = stack[stack.length - 1];
    const open: Open = {
      tag,
      proofSurface: (parent?.proofSurface ?? false) || attrs.has("data-proof-surface"),
      digest: attrs.get("data-provenance-digest") ?? parent?.digest ?? null,
      synthetic: attrs.get("data-synthetic") === "true",
      innerStart: m.index + m[0].length,
    };
    if (VISUAL.has(tag)) out.visuals.push({ tag, governed: open.proofSurface, digest: open.digest });
    if (!VOID.has(tag) && !m[3]!.endsWith("/")) stack.push(open);
    else if (open.synthetic) { out.syntheticFrames += 1; out.unlabelledSynthetic += 1; }
  }
  return out;
}

/** Why a render fails the contract: an ungoverned-by-digest visual under a surface, or a synthetic frame without its label. */
export function renderViolations(scan: RenderScan): string[] {
  const found: string[] = [];
  const bare = scan.visuals.filter((v) => v.governed && v.digest === null).length;
  if (bare > 0) found.push(`${bare} visual(s) inside a proof surface with no data-provenance-digest`);
  if (scan.unlabelledSynthetic > 0) found.push(`${scan.unlabelledSynthetic} synthetic frame(s) without the in-frame label`);
  return found;
}
