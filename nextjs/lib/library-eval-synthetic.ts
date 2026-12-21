import { createHash } from "node:crypto";
import { seededRandom, type EvalDoc } from "./library-eval";
import { GOLD_MANIFEST_SCHEMA, GOLD_SET_REQUIREMENTS, type GoldManifest } from "./library-eval-manifest";

/*
  SYNTHETIC. Templated sentences built from the label-set-v0 keywords, generated deterministically from a seed.
  It exists to exercise the pipeline (partition -> aggregate -> evaluate -> gate) end to end and to give the
  tests something to chew on. It is NOT a gold set: nobody labelled it, it was written from the same keyword
  list the rules baseline reads, and no number computed from it says anything about real documents. Every
  document carries provenance "synthetic", and its manifest is UNSIGNED (see buildSyntheticManifest): no private key exists in the
  repository, so nothing here can produce a manifest the gate would trust.
*/

export type SyntheticDoc = EvalDoc & Readonly<{ provenance: "synthetic"; text: string; kind: "typed" | "mixed" | "noise" | "empty" }>;

const SENTENCES: Readonly<Record<string, Readonly<Record<"en" | "ko", string>>>> = {
  contract: { en: "This Agreement is made between the parties under the governing law. ", ko: "본 근로계약서는 양 당사자가 체결하며 준거법에 따른다. " },
  invoice: { en: "Invoice number 42: subtotal and amount due, payment terms apply. ", ko: "세금계산서 공급가액 및 청구 금액 납부기한 안내. " },
  report: { en: "Executive summary: findings, recommendations and conclusion of the methodology. ", ko: "보고서 요약 및 결론, 조사 결과. " },
  policy: { en: "This policy sets the procedure; staff shall comply with the regulation. ", ko: "본 규정과 지침은 시행일부터 적용한다. " },
};
const TYPES = Object.keys(SENTENCES);
const FILLER = "lorem ipsum dolor sit amet consectetur ";

/** 70% typed, 10% mixed (two types in equal measure), 15% no signal, 5% empty; by construction, not by measurement. */
export function buildSyntheticCorpus(count: number, seed = 20261130): SyntheticDoc[] {
  const rng = seededRandom(seed);
  return Array.from({ length: count }, (_, at) => {
    const language = at % 2 === 0 ? "en" : "ko";
    const domain = at % 3 === 0 ? "legal" : "finance";
    const roll = rng();
    const base = { id: `syn-${at}`, language, domain, provenance: "synthetic" as const };
    const pick = () => TYPES[Math.floor(rng() * TYPES.length)]!;
    const repeats = 2 + Math.floor(rng() * 4);
    if (roll < 0.7) {
      const type = pick();
      return { ...base, kind: "typed" as const, gold: [type], text: (SENTENCES[type]![language as "en"] + FILLER.repeat(5)).repeat(repeats) };
    }
    if (roll < 0.8) {
      const first = pick();
      const second = TYPES[(TYPES.indexOf(first) + 1) % TYPES.length]!;
      return { ...base, kind: "mixed" as const, gold: [first, second],
        text: (SENTENCES[first]![language as "en"] + SENTENCES[second]![language as "en"]).repeat(repeats) };
    }
    if (roll < 0.95) return { ...base, kind: "noise" as const, gold: ["other"], text: FILLER.repeat(20 * repeats) };
    return { ...base, kind: "empty" as const, gold: ["other"], text: "" };
  });
}

/**
 * The manifest of a synthetic corpus: provenance "synthetic", rights not cleared, no agreement figure and NO SIGNATURE. The
 * repository holds no private key, so there is no way here (or anywhere in it) to sign one, let alone relabel it into a
 * manifest the gate trusts: a relabelled copy has no valid signature, and the registry of trusted keys is empty.
 */
export function buildSyntheticManifest(corpus: readonly SyntheticDoc[]): GoldManifest {
  const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
  return {
    schema: GOLD_MANIFEST_SCHEMA, provenance: "synthetic", signerKeyId: "none", signedAt: "1970-01-01T00:00:00Z",
    labellerInstructions: { ref: "SYNTHETIC-NONE", sha256: digest("synthetic: no instructions") },
    rights: { cleared: false, referenceId: "" },
    strata: { definitionSha256: digest("synthetic strata"), minDocsPerStratum: GOLD_SET_REQUIREMENTS.minDocsPerStratum, language: ["en", "ko"], domain: ["legal", "finance"] },
    documents: corpus.map((d) => ({ id: d.id, contentSha256: digest(d.text), language: d.language, domain: d.domain, gold: d.gold })),
    agreement: null, signature: null,
  };
}
