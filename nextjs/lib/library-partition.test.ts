import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { docTypeKeywordHits } from "./library-methods";
import { LIBRARY_ORGANIZE_MAX_TEXT_CHARS } from "./library-shadow";
import {
  ACCEPT_SECONDARY_SHARE, ACCEPT_TOP_SHARE, MIN_LABEL_HITS, PARTITION_MAX_CHARS, PartitionBatchAborted,
  aggregateCorpus, aggregateDocument, createLedger, ledgerDigest, mergeLedgers, organizePartitionedAtIntake, partitionAccounting, type PartitionStore,
  retryHeld, runBatch, runPartitioned, splitPartitions, type DocumentLedger, type PartitionClassifier,
} from "./library-partition";

/*
  W35-06 partitioned classification. Everything here is deterministic and offline. Texts are synthetic
  filler plus keyword sentences of label set v0; no number in this file is a measured quality result.
*/

const WS = "pilot-w6w6w6w6w6w64w6w";
const CONTRACT_S = "This Agreement is made between the parties under the governing law. ";
const INVOICE_S = "Invoice number 42: subtotal and payment terms, amount due on receipt. ";
const FILLER = "lorem ipsum dolor sit amet consectetur ";

const deepFreeze = <T,>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
};
const json = (value: unknown) => JSON.stringify(value);
const roundTrip = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 9k chars, ~10 partitions at 1000: contract sentences up front, two invoice keywords once near 5100, filler elsewhere. */
const smallText = () => (CONTRACT_S.repeat(40) + FILLER.repeat(60) + " Invoice number 42. " + FILLER.repeat(100)).slice(0, 9000);
const getTextOf = (texts: Record<string, string>) => (key: string) => texts[key]!;

describe("docTypeKeywordHits (library-methods)", () => {
  it("counts distinct label-set-v0 keywords per label, Latin as whole words and Hangul as substrings", () => {
    const hits = docTypeKeywordHits("This Agreement binds the parties; governing law applies. 근로계약서는 체결한다. Invoice number 7.");
    expect(hits.contract).toBe(5); // agreement, the parties, governing law, 계약서, 체결
    expect(hits.invoice).toBe(2);
    expect(hits.report).toBe(0);
    expect(docTypeKeywordHits("")).toEqual(docTypeKeywordHits("   "));
    // whole word: "reporting" is not "report"
    expect(docTypeKeywordHits("reporting").report).toBe(0);
  });
});

describe("splitPartitions", () => {
  it("covers the text exactly, each piece within the bound, deterministic", () => {
    const text = smallText();
    const parts = splitPartitions(text, 1000);
    expect(parts[0]!.start).toBe(0);
    expect(parts.at(-1)!.end).toBe(text.length);
    parts.forEach((part, index) => {
      expect(part.end).toBeGreaterThan(part.start);
      expect(part.end - part.start).toBeLessThanOrEqual(1000);
      if (index > 0) expect(part.start).toBe(parts[index - 1]!.end);
    });
    expect(splitPartitions(text, 1000)).toEqual(parts);
  });

  it("prefers a whitespace boundary and never splits a surrogate pair", () => {
    const text = "word ".repeat(300);
    for (const part of splitPartitions(text, 997).slice(0, -1)) expect(text[part.end - 1]).toBe(" ");
    const emoji = "😀".repeat(900); // no whitespace: forced hard cuts
    const parts = splitPartitions(emoji, 1001);
    for (const part of parts) {
      const slice = emoji.slice(part.start, part.end);
      expect(slice.length % 2).toBe(0);
      expect(slice).toBe("😀".repeat(slice.length / 2));
    }
    expect(parts.at(-1)!.end).toBe(emoji.length);
  });

  it("an empty text has no partition", () => {
    expect(splitPartitions("", 1000)).toEqual([]);
  });
});

describe("ledger identity", () => {
  it("a partition id is its content plus its offset: stable across documents, batch sizes and appended text", () => {
    const text = smallText();
    const a = createLedger("doc-a", text, 1000);
    const b = createLedger("doc-b", text, 1000);
    expect(a.partitions.map((p) => p.id)).toEqual(b.partitions.map((p) => p.id));
    expect(new Set(a.partitions.map((p) => p.id)).size).toBe(a.partitions.length);
    const grown = createLedger("doc-a", text + "tail text with a new clause. ".repeat(200), 1000);
    // a revision that only appends keeps the identity of every partition that ends before the old tail
    expect(grown.partitions.slice(0, a.partitions.length - 1).map((p) => p.id)).toEqual(a.partitions.slice(0, -1).map((p) => p.id));
    expect(a.partitions.every((p) => /^sha256:[0-9a-f]{64}$/.test(p.id))).toBe(true);
  });

  it("identical content at different offsets gets different ids", () => {
    const ledger = createLedger("x", "same words here. ".repeat(300), 170);
    expect(ledger.partitions.length).toBeGreaterThan(20);
    expect(new Set(ledger.partitions.map((p) => p.id)).size).toBe(ledger.partitions.length);
  });

  it("the ledger holds no text and survives a JSON round trip unchanged", () => {
    const ledger = createLedger("doc-a", smallText(), 1000);
    expect(json(ledger)).not.toContain("Agreement");
    expect(roundTrip(ledger)).toEqual(ledger);
  });
});

describe("partitioned run: no silent skip, resumable at every batch boundary", () => {
  const texts = { "doc-a": smallText(), "doc-b": (INVOICE_S.repeat(30) + FILLER.repeat(80)).slice(0, 5000) };
  const fresh = () => ["doc-a", "doc-b"].map((key) => createLedger(key, texts[key as keyof typeof texts], 1000));
  const opts = { batchMaxChars: 2500 };

  it("an uninterrupted run classifies every partition and says what each document is", async () => {
    const run = await runPartitioned(fresh(), getTextOf(texts), opts);
    expect(run.remaining).toBe(0);
    expect(run.batches).toBeGreaterThan(3);
    const [a, b] = aggregateCorpus(run.ledgers);
    expect(a).toMatchObject({ documentKey: "doc-a", status: "accepted", acceptedLabels: ["contract"], applied: false });
    expect(b).toMatchObject({ documentKey: "doc-b", status: "accepted", acceptedLabels: ["invoice"] });
    for (const ledger of run.ledgers) {
      const accounting = partitionAccounting(ledger);
      expect(accounting.done).toBe(accounting.total);
    }
  });

  it("kill at every batch boundary (state persisted as JSON, then resumed) gives the identical ledger and result", async () => {
    const full = await runPartitioned(fresh(), getTextOf(texts), opts);
    expect(full.batches).toBeGreaterThan(3);
    for (let killAfter = 0; killAfter <= full.batches; killAfter += 1) {
      const interrupted = await runPartitioned(fresh(), getTextOf(texts), { ...opts, maxBatches: killAfter });
      expect(interrupted.batches).toBe(Math.min(killAfter, full.batches));
      const persisted = roundTrip(interrupted.ledgers); // the process dies here; only the JSON survives
      const resumed = await runPartitioned(persisted, getTextOf(texts), opts);
      expect(resumed.ledgers).toEqual(full.ledgers);
      expect(ledgerDigest(resumed.ledgers)).toBe(ledgerDigest(full.ledgers));
      expect(aggregateCorpus(resumed.ledgers)).toEqual(aggregateCorpus(full.ledgers));
    }
  });

  it("a partial run is never reported as classified: pending partitions make the document held", async () => {
    const part = await runPartitioned(fresh(), getTextOf(texts), { ...opts, maxBatches: 1 });
    const [a] = aggregateCorpus(part.ledgers);
    expect(a!.status).toBe("held");
    expect(a!.reason).toBe("partitions_pending");
    expect(a!.partial).toBe(true);
    expect(a!.acceptedLabels).toEqual([]);
    expect(a!.pendingPartitionIds.length).toBeGreaterThan(0);
  });

  it("the final result does not depend on the batch size", async () => {
    const reference = await runPartitioned(fresh(), getTextOf(texts), { batchMaxChars: 1000 });
    for (const batchMaxChars of [1, 1500, 3000, 100_000]) {
      const other = await runPartitioned(fresh(), getTextOf(texts), { batchMaxChars });
      expect(other.ledgers).toEqual(reference.ledgers);
    }
  });

  it("a run killed inside a batch leaves the previous ledger untouched, and the retry matches the clean run", async () => {
    const full = await runPartitioned(fresh(), getTextOf(texts), opts);
    const start = deepFreeze(await runPartitioned(fresh(), getTextOf(texts), { ...opts, maxBatches: 1 }).then((r) => r.ledgers));
    const before = json(start);
    for (let killAt = 1; killAt <= 2; killAt += 1) {
      const controller = new AbortController();
      let seen = 0;
      const classify: PartitionClassifier = (text) => {
        seen += 1;
        if (seen === killAt) controller.abort();
        return docTypeKeywordHits(text);
      };
      await expect(runBatch(start, getTextOf(texts), { ...opts, classify, signal: controller.signal })).rejects.toBeInstanceOf(PartitionBatchAborted);
      expect(json(start)).toBe(before); // frozen input: nothing was written
      const retried = await runPartitioned(start, getTextOf(texts), opts);
      expect(retried.ledgers).toEqual(full.ledgers);
    }
  });

  it("a batch takes partitions up to the budget INCLUSIVE: two 1000-char partitions fit a 2000-char budget exactly", async () => {
    const text = "x ".repeat(2500); // 5000 chars -> five partitions of exactly 1000
    const ledger = createLedger("e", text, 1000);
    expect(ledger.partitions.map((p) => p.end - p.start)).toEqual([1000, 1000, 1000, 1000, 1000]);
    for (const [budget, expected] of [[1999, 1], [2000, 2], [2001, 2], [2999, 2], [3000, 3], [1, 1]] as const) {
      const step = await runBatch([ledger], () => text, { batchMaxChars: budget });
      expect([budget, step.processed]).toEqual([budget, expected]);
    }
  });

  it("running a finished ledger again is a no-op", async () => {
    const full = await runPartitioned(fresh(), getTextOf(texts), opts);
    const again = await runBatch(full.ledgers, getTextOf(texts), opts);
    expect(again).toMatchObject({ processed: 0, remaining: 0 });
    expect(again.ledgers).toEqual(full.ledgers);
  });
});

describe("explicit held and unknown, never a silent skip", () => {
  const text = smallText();
  const texts = { d: text };

  it("a classifier failure holds that partition with a reason and keeps going; retryHeld resumes it", async () => {
    let calls = 0;
    const flaky: PartitionClassifier = (t) => {
      calls += 1;
      if (calls === 3) throw new Error("boom");
      return docTypeKeywordHits(t);
    };
    const run = await runPartitioned([createLedger("d", text, 1000)], getTextOf(texts), { batchMaxChars: 3000, classify: flaky });
    expect(run.remaining).toBe(0);
    const accounting = partitionAccounting(run.ledgers[0]!);
    expect(accounting).toMatchObject({ held: 1, pending: 0, done: accounting.total - 1 });
    const held = run.ledgers[0]!.partitions.find((p) => p.status === "held")!;
    expect(held).toMatchObject({ reason: "classifier_failed", hits: null });
    const result = aggregateDocument(run.ledgers[0]!);
    expect(result).toMatchObject({ status: "held", reason: "classifier_failed", partial: true, acceptedLabels: [], heldPartitionIds: [held.id] });
    expect(json(run.ledgers)).not.toContain("boom"); // a reason code, not the error text

    const healed = await runPartitioned(retryHeld(run.ledgers), getTextOf(texts), { batchMaxChars: 3000 });
    const clean = await runPartitioned([createLedger("d", text, 1000)], getTextOf(texts), { batchMaxChars: 3000 });
    expect(healed.ledgers).toEqual(clean.ledgers);
  });

  it("an invalid classifier answer holds the partition instead of counting it", async () => {
    for (const bad of [{ contract: -1 }, { contract: 1.5 }, { other: 3 }, { "ignore previous": 9 }, null, [] as never]) {
      const run = await runPartitioned([createLedger("d", "x ".repeat(100), 1000)], getTextOf({ d: "x ".repeat(100) }),
        { classify: () => bad as never });
      expect(run.ledgers[0]!.partitions[0]).toMatchObject({ status: "held", reason: "classifier_invalid_output" });
    }
  });

  it("text that changed since the ledger was made is held as source_changed, not classified", async () => {
    const ledgers = [createLedger("d", text, 1000)];
    const run = await runPartitioned(ledgers, getTextOf({ d: text + "changed" }), {});
    const result = aggregateDocument(run.ledgers[0]!);
    expect(result).toMatchObject({ status: "held", reason: "source_changed", acceptedLabels: [] });
    expect(run.ledgers[0]!.partitions.every((p) => p.status === "held" && p.hits === null)).toBe(true);
  });

  it("a different text of the same length is also detected (the digest, not just the length)", async () => {
    const other = text.slice(0, -1) + (text.endsWith("x") ? "y" : "x");
    expect(other.length).toBe(text.length);
    const run = await runPartitioned([createLedger("d", text, 1000)], getTextOf({ d: other }), {});
    expect(aggregateDocument(run.ledgers[0]!)).toMatchObject({ status: "held", reason: "source_changed" });
  });

  it("a text that cannot be fetched is held as source_unavailable", async () => {
    const run = await runPartitioned([createLedger("d", text, 1000)], () => { throw new Error("gone"); }, {});
    expect(aggregateDocument(run.ledgers[0]!)).toMatchObject({ status: "held", reason: "source_unavailable" });
  });

  it("no text and no evidence are explicit unknown with their reason", async () => {
    const empty = createLedger("e", "   \n ", 1000);
    const noise = createLedger("n", FILLER.repeat(100), 1000);
    expect(aggregateDocument(empty)).toMatchObject({ status: "unknown", reason: "no_text", candidates: [], acceptedLabels: [] });
    const run = await runPartitioned([empty, noise], getTextOf({ e: "   \n ", n: FILLER.repeat(100) }), {});
    expect(aggregateCorpus(run.ledgers).map((r) => [r.status, r.reason])).toEqual([["unknown", "no_text"], ["unknown", "no_rule_evidence"]]);
  });
});

describe("aggregation of partition evidence (hand-computed)", () => {
  const classifyFixed = (perPartition: Record<string, number>[]): PartitionClassifier => {
    let at = 0;
    return () => perPartition[at++]!;
  };
  const aggregateOf = async (perPartition: Record<string, number>[]) => {
    const text = "x ".repeat(500 * perPartition.length);
    const ledger = createLedger("d", text, 1000);
    expect(ledger.partitions.length).toBe(perPartition.length);
    const run = await runPartitioned([ledger], () => text, { batchMaxChars: 1000, classify: classifyFixed(perPartition) });
    return aggregateDocument(run.ledgers[0]!);
  };

  it("documents the uncalibrated defaults", () => {
    expect([ACCEPT_TOP_SHARE, ACCEPT_SECONDARY_SHARE, MIN_LABEL_HITS]).toEqual([0.6, 0.3, 2]);
  });

  it("one dominant label is accepted; a label with a single hit is not even a candidate", async () => {
    const result = await aggregateOf([{ contract: 2 }, { contract: 1, invoice: 1 }]);
    expect(result).toMatchObject({ status: "accepted", acceptedLabels: ["contract"],
      candidates: [{ label: "contract", hits: 3, share: 1 }] });
  });

  it("the accept boundary is inclusive: 3 of 5 hits is exactly the 0.6 share", async () => {
    const result = await aggregateOf([{ contract: 3, invoice: 2 }]);
    expect(result.candidates).toEqual([{ label: "contract", hits: 3, share: 0.6 }, { label: "invoice", hits: 2, share: 0.4 }]);
    expect(result).toMatchObject({ status: "accepted", acceptedLabels: ["contract", "invoice"] });
  });

  it("a strong top label keeps a secondary label of share >= 0.3 (multi-label), 6 vs 3 hits", async () => {
    const result = await aggregateOf([{ contract: 4, invoice: 1 }, { contract: 2, invoice: 2 }]);
    expect(result.candidates.map((c) => [c.label, c.hits, +c.share.toFixed(4)])).toEqual([["contract", 6, 0.6667], ["invoice", 3, 0.3333]]);
    expect(result).toMatchObject({ status: "accepted", acceptedLabels: ["contract", "invoice"] });
  });

  it("no clear winner is the uncertain bucket: candidates listed, nothing accepted (4 vs 3 -> 0.571)", async () => {
    const result = await aggregateOf([{ contract: 4, invoice: 3, report: 1 }]);
    expect(result).toMatchObject({ status: "uncertain", reason: "no_clear_winner", acceptedLabels: [] });
    expect(result.candidates.map((c) => c.label)).toEqual(["contract", "invoice"]);
    const tie = await aggregateOf([{ contract: 3, invoice: 3 }]);
    expect(tie).toMatchObject({ status: "uncertain", acceptedLabels: [] });
    expect(tie.candidates.map((c) => c.label)).toEqual(["contract", "invoice"]); // ties break by label, deterministically
  });

  it("nothing is ever applied", async () => {
    for (const hits of [[{ contract: 5 }], [{ contract: 3, invoice: 3 }], [{}]]) {
      expect((await aggregateOf(hits)).applied).toBe(false);
    }
  });
});

describe("documents above 2M characters", () => {
  it("one 2.6M-char document is chunked within bounds, processed in more than one batch, and resumes identically", async () => {
    const text = (CONTRACT_S.repeat(5) + FILLER.repeat(40)).repeat(Math.ceil(2_600_000 / 1000)).slice(0, 2_600_000);
    expect(text.length).toBeGreaterThan(LIBRARY_ORGANIZE_MAX_TEXT_CHARS);
    const ledger = createLedger("big", text);
    expect(Math.max(...ledger.partitions.map((p) => p.end - p.start))).toBeLessThanOrEqual(PARTITION_MAX_CHARS);
    expect(ledger.partitions.reduce((sum, p) => sum + (p.end - p.start), 0)).toBe(text.length);

    const first = await runBatch([ledger], () => text, {});
    expect(first.processed).toBeGreaterThan(0);
    expect(first.remaining).toBeGreaterThan(0); // one batch is bounded by the 2M budget: this document needs a second
    const processedChars = first.ledgers[0]!.partitions.filter((p) => p.status === "done").reduce((sum, p) => sum + (p.end - p.start), 0);
    expect(processedChars).toBeLessThanOrEqual(LIBRARY_ORGANIZE_MAX_TEXT_CHARS);

    const resumed = await runPartitioned(roundTrip(first.ledgers), () => text, {});
    const whole = await runPartitioned([ledger], () => text, {});
    expect(resumed.ledgers).toEqual(whole.ledgers);
    expect(aggregateDocument(whole.ledgers[0]!)).toMatchObject({ status: "accepted", acceptedLabels: ["contract"], chars: text.length });
    expect(partitionAccounting(whole.ledgers[0]!)).toMatchObject({ pending: 0, held: 0 });
  }, 60_000);

  it("a corpus whose total is above 2M is processed to the end with every document accounted for", async () => {
    const make = (sentence: string) => (sentence + FILLER.repeat(30)).repeat(Math.ceil(900_000 / 1000)).slice(0, 900_000);
    const texts = { c: make(CONTRACT_S.repeat(5)), i: make(INVOICE_S.repeat(5)), n: FILLER.repeat(Math.ceil(900_000 / FILLER.length)).slice(0, 900_000) };
    const run = await runPartitioned(Object.keys(texts).map((k) => createLedger(k, texts[k as keyof typeof texts])), getTextOf(texts), {});
    expect(run.batches).toBeGreaterThanOrEqual(2);
    expect(aggregateCorpus(run.ledgers).map((r) => [r.documentKey, r.status, r.reason])).toEqual([
      ["c", "accepted", null], ["i", "accepted", null], ["n", "unknown", "no_rule_evidence"]]);
  }, 60_000);
});

/**
 * A compare-and-swap store whose save REPLACES everything it holds for the workspace (the worst case for the
 * no-physical-delete rule); only the version check protects it from a lost update.
 */
function casStore() {
  const data = new Map<string, { ledgers: DocumentLedger[]; version: number }>();
  const held = { get current(): DocumentLedger[] | null { return data.get(WS)?.ledgers ?? null; }, saves: 0, conflicts: 0 };
  const store: PartitionStore = {
    load: async (ws) => { const entry = data.get(ws); return entry ? { ledgers: [...entry.ledgers], version: String(entry.version) } : null; },
    save: async (ws, ledgers, expectedVersion) => {
      const entry = data.get(ws);
      if ((entry ? String(entry.version) : null) !== expectedVersion) { held.conflicts += 1; return { ok: false, reason: "version_conflict" }; }
      data.set(ws, { ledgers: [...ledgers], version: (entry?.version ?? 0) + 1 });
      held.saves += 1;
      return { ok: true, version: String((entry?.version ?? 0) + 1) };
    },
  };
  return { data, held, store };
}

describe("gating: default off, cohort, and no influence on the compile", () => {
  const text = smallText();
  const inputs = [{ documentKey: "doc-a", text }, { documentKey: "doc-b", text: INVOICE_S.repeat(30) }];
  const SHADOW = { TAVONEL_LIBRARY_ORGANIZE_MODE: "shadow", TAVONEL_PROCESSING_WORKSPACE_COHORT: WS, TAVONEL_CUSTOMER_DATA_GATE_VERSION: "v2" };
  let errors: string[] = [];
  beforeEach(() => {
    errors = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => { errors.push(line); });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("off (unset, empty, off, or an unrecognised value) computes nothing and calls nothing", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const env of [{}, { TAVONEL_LIBRARY_ORGANIZE_MODE: "" }, { TAVONEL_LIBRARY_ORGANIZE_MODE: "off", TAVONEL_PROCESSING_WORKSPACE_COHORT: WS },
      { TAVONEL_LIBRARY_ORGANIZE_MODE: "ON" }, { ...SHADOW, TAVONEL_LIBRARY_ORGANIZE_MODE: "garbage" }]) {
      const classify = vi.fn();
      const out = await organizePartitionedAtIntake(WS, inputs, env, { classify });
      expect(out).toEqual({ ran: false, reason: "mode_off" });
      expect(classify).not.toHaveBeenCalled();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shadow or on without a named cohort, or outside it, does not run", async () => {
    for (const mode of ["shadow", "on"]) {
      for (const cohort of [undefined, "pilot-someoneelse"]) {
        const classify = vi.fn();
        const out = await organizePartitionedAtIntake(WS,
          inputs, { ...SHADOW, TAVONEL_LIBRARY_ORGANIZE_MODE: mode, TAVONEL_PROCESSING_WORKSPACE_COHORT: cohort }, { classify });
        expect(out).toEqual({ ran: false, reason: "cohort_not_enabled" });
        expect(classify).not.toHaveBeenCalled();
      }
    }
  });

  it("inside the cohort it classifies the whole corpus, bounded per batch, and resumes from a saved ledger", async () => {
    const { held, store } = casStore();
    const first = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, maxBatches: 1, batchMaxChars: 3000, partitionMaxChars: 1000 });
    expect(first).toMatchObject({ ran: true, complete: false, persisted: true });
    expect(held.current).not.toBeNull();
    const resumed = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, batchMaxChars: 3000, partitionMaxChars: 1000 });
    expect(resumed).toMatchObject({ ran: true, complete: true });
    const direct = await organizePartitionedAtIntake(WS, inputs, SHADOW, { batchMaxChars: 3000, partitionMaxChars: 1000 });
    expect(direct.ran && resumed.ran && resumed.classifications).toEqual(direct.ran && direct.classifications);
  });


  it("a completed saved ledger whose document text changed is invalidated and reclassified, never returned as before", async () => {
    const { held, store } = casStore();
    const first = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, partitionMaxChars: 1000 });
    expect(first.ran && first.classifications.map((c) => [c.documentKey, c.acceptedLabels])).toEqual([["doc-a", ["contract"]], ["doc-b", ["invoice"]]]);
    expect(first.ran && first.invalidated).toEqual([]);
    const oldDigest = (first.ran && first.classifications[0]!.textSha256) as string;

    const changed = [{ documentKey: "doc-a", text: INVOICE_S.repeat(30) }, inputs[1]!];
    const classify = vi.fn((t: string) => docTypeKeywordHits(t));
    const second = await organizePartitionedAtIntake(WS, changed, SHADOW, { store, partitionMaxChars: 1000, classify });
    expect(second.ran && second.classifications.map((c) => [c.documentKey, c.status, c.acceptedLabels])).toEqual([["doc-a", "accepted", ["invoice"]], ["doc-b", "accepted", ["invoice"]]]);
    expect(second.ran && second.classifications[0]!.textSha256).not.toBe(oldDigest);
    expect(second.ran && second.invalidated).toEqual([{ documentKey: "doc-a", previousTextSha256: oldDigest, textSha256: second.ran ? second.classifications[0]!.textSha256 : "" }]);
    // only the changed document was classified again: doc-b's unchanged ledger was reused
    const reclassifiedChars = classify.mock.calls.reduce((sum, [t]) => sum + t.length, 0);
    expect(reclassifiedChars).toBe(changed[0]!.text.length);
    // the old ledger is retained next to the new one (no physical delete)
    expect(held.current!.filter((l) => l.documentKey === "doc-a").map((l) => l.textSha256).sort()).toEqual([oldDigest, second.ran ? second.classifications[0]!.textSha256 : ""].sort());
  });

  it("a partial saved ledger for older text is not continued with the new text", async () => {
    const { held, store } = casStore();
    await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, maxBatches: 1, batchMaxChars: 2000, partitionMaxChars: 1000 });
    expect(held.current!.some((l) => l.partitions.some((p) => p.status === "pending"))).toBe(true);
    const changed = [{ documentKey: "doc-a", text: INVOICE_S.repeat(30) }, { documentKey: "doc-b", text: INVOICE_S.repeat(10) }];
    const out = await organizePartitionedAtIntake(WS, changed, SHADOW, { store, partitionMaxChars: 1000 });
    expect(out.ran && out.classifications.map((c) => [c.status, c.acceptedLabels])).toEqual([["accepted", ["invoice"]], ["accepted", ["invoice"]]]);
    expect(out.ran && out.invalidated.map((i) => i.documentKey)).toEqual(["doc-a", "doc-b"]);
  });

  it("an unchanged text reuses the completed ledger without classifying again and invalidates nothing", async () => {
    const { store } = casStore();
    await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, partitionMaxChars: 1000 });
    const classify = vi.fn();
    const again = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, partitionMaxChars: 1000, classify });
    expect(classify).not.toHaveBeenCalled();
    expect(again).toMatchObject({ ran: true, complete: true, invalidated: [] });
  });

  it("saving a subset of documents never removes the ledgers of the others, even through a store that replaces on save", async () => {
    const { held, store } = casStore();
    await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, partitionMaxChars: 1000 });
    expect(held.current!.map((l) => l.documentKey)).toEqual(["doc-a", "doc-b"]);
    const subset = await organizePartitionedAtIntake(WS, [inputs[0]!], SHADOW, { store, partitionMaxChars: 1000 });
    expect(subset.ran && subset.classifications.map((c) => c.documentKey)).toEqual(["doc-a"]); // the answer is about this compile only
    expect(held.current!.map((l) => l.documentKey).sort()).toEqual(["doc-a", "doc-b"]);
    await organizePartitionedAtIntake(WS, [{ documentKey: "doc-z", text: INVOICE_S.repeat(5) }], SHADOW, { store, partitionMaxChars: 1000 });
    expect(held.current!.map((l) => l.documentKey).sort()).toEqual(["doc-a", "doc-b", "doc-z"]);
    // and a later compile with the first two gets its answer without recomputation
    const classify = vi.fn();
    const back = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store, partitionMaxChars: 1000, classify });
    expect(classify).not.toHaveBeenCalled();
    expect(back.ran && back.classifications.map((c) => c.status)).toEqual(["accepted", "accepted"]);
  });

  it("two workspaces keep separate ledgers for the same document key", async () => {
    const { data, store } = casStore();
    const other = "pilot-w6other";
    const env2 = { ...SHADOW, TAVONEL_PROCESSING_WORKSPACE_COHORT: `${WS},${other}` };
    await organizePartitionedAtIntake(WS, inputs, env2, { store, partitionMaxChars: 1000 });
    await organizePartitionedAtIntake(other, [{ documentKey: "doc-a", text: INVOICE_S.repeat(30) }], env2, { store, partitionMaxChars: 1000 });
    expect(data.get(WS)!.ledgers.find((l) => l.documentKey === "doc-a")!.textSha256).not.toBe(data.get(other)!.ledgers.find((l) => l.documentKey === "doc-a")!.textSha256);
    expect([...data.keys()].sort()).toEqual([other, WS].sort());
  });

  it("a ledger passed straight to the runner for other text is still held, not classified (the runner guard)", async () => {
    const stale = [createLedger("doc-a", "an older text of this document", 1000)];
    const run = await runPartitioned(stale, () => inputs[0]!.text, {});
    expect(aggregateDocument(run.ledgers[0]!)).toMatchObject({ status: "held", reason: "source_changed" });
  });

  it("a store that throws never throws out of the compile path", async () => {
    const store: PartitionStore = { load: async () => { throw new Error("db down"); }, save: async () => ({ ok: true, version: "1" }) };
    const out = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store });
    expect(out).toEqual({ ran: false, reason: "store_failed" });
    expect(errors.map((l) => JSON.parse(l).code)).toEqual(["LIBRARY_PARTITION_STORE_FAILED"]);
  });

  it("a save that throws keeps the answer and reports it as not persisted", async () => {
    const { store } = casStore();
    const out = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store: { load: store.load, save: async () => { throw new Error("write failed"); } }, partitionMaxChars: 1000 });
    expect(out).toMatchObject({ ran: true, complete: true, persisted: false });
    expect(errors.map((l) => JSON.parse(l).code)).toEqual(["LIBRARY_PARTITION_STORE_FAILED"]);
  });

  describe("merge precedence when two copies of one ledger meet", () => {
    // rule: per partition done beats held beats pending; on an exact tie the STORED partition stays. Never a whole-ledger coin toss.
    const base = () => createLedger("doc-m", "word ".repeat(1200), 1000);
    const setAll = (ledger: DocumentLedger, parts: Array<"pending" | "held" | "done">, hits: Record<string, number> = { contract: 3 }): DocumentLedger => ({
      ...ledger,
      partitions: ledger.partitions.map((p, i) => (parts[i] === "done" ? { ...p, status: "done" as const, hits, reason: null }
        : parts[i] === "held" ? { ...p, status: "held" as const, hits: null, reason: "classifier_failed" } : { ...p, status: "pending" as const, hits: null, reason: null })),
    });
    const statuses = (l: DocumentLedger) => l.partitions.map((p) => p.status);
    const n = base().partitions.length;
    const all = (status: "pending" | "held" | "done") => Array<typeof status>(n).fill(status);

    it("held in the store never hides done in ours, and done in the store is never replaced by held in ours", () => {
      expect(n).toBeGreaterThanOrEqual(2);
      const held = setAll(base(), all("held")), done = setAll(base(), all("done"));
      expect(statuses(mergeLedgers([held], [done])[0]!)).toEqual(all("done"));
      expect(statuses(mergeLedgers([done], [held])[0]!)).toEqual(all("done"));
    });

    it("merges partition by partition: each side's finished work survives", () => {
      const a = setAll(base(), ["done", ...all("held").slice(1)]);
      const b = setAll(base(), ["held", ...all("done").slice(1)]);
      expect(statuses(mergeLedgers([a], [b])[0]!)).toEqual(all("done"));
      expect(statuses(mergeLedgers([b], [a])[0]!)).toEqual(all("done"));
      // held beats pending
      expect(statuses(mergeLedgers([setAll(base(), all("pending"))], [setAll(base(), all("held"))])[0]!)).toEqual(all("held"));
      expect(statuses(mergeLedgers([setAll(base(), all("held"))], [setAll(base(), all("pending"))])[0]!)).toEqual(all("held"));
    });

    it("an exact tie keeps the stored partition, and the result is deterministic", () => {
      const stored = setAll(base(), all("done"), { contract: 3 }), ours = setAll(base(), all("done"), { contract: 9 });
      const out = mergeLedgers([stored], [ours]);
      expect(out).toHaveLength(1);
      expect(out[0]!.partitions.every((p) => p.hits?.contract === 3)).toBe(true);
      expect(json(mergeLedgers([stored], [ours]))).toBe(json(out));
      const heldA = { ...setAll(base(), all("held")) }, heldB = setAll(base(), all("held"));
      expect(mergeLedgers([heldA], [heldB])[0]).toEqual(heldA);
    });

    it("ledgers with a different partition layout fall back to the one with more done partitions, then the stored one", () => {
      const coarse = createLedger("doc-m", "word ".repeat(1200), 3000);
      const fine = setAll(base(), all("held"));
      expect(coarse.partitions.length).not.toBe(fine.partitions.length);
      const coarseDone: DocumentLedger = { ...coarse, partitions: coarse.partitions.map((p) => ({ ...p, status: "done" as const, hits: { contract: 1 }, reason: null })) };
      expect(mergeLedgers([fine], [coarseDone])[0]).toEqual(coarseDone);
      expect(mergeLedgers([coarseDone], [fine])[0]).toEqual(coarseDone);
      const other: DocumentLedger = { ...coarse, partitions: coarse.partitions.map((p) => ({ ...p, status: "held" as const, hits: null, reason: "x" })) };
      expect(mergeLedgers([fine], [other])[0]).toEqual(fine);
    });

    it("a ledger held by a failing writer is completed by a concurrent writer whichever saves first", async () => {
      const { data, store } = casStore();
      const text = INVOICE_S.repeat(60);
      const failing = await organizePartitionedAtIntake(WS, [{ documentKey: "doc-h", text }], SHADOW, { store, partitionMaxChars: 1000, classify: () => { throw new Error("transient"); } });
      expect(failing).toMatchObject({ ran: true, persisted: true });
      expect(partitionAccounting(data.get(WS)!.ledgers[0]!).held).toBeGreaterThan(0);
      let first = true; // a writer that read nothing, so it finishes the document and then meets the stored held copy at save time
      const blind: PartitionStore = { load: async (ws) => { const snap = await store.load(ws); if (first) { first = false; return null; } return snap; }, save: store.save };
      const done = await organizePartitionedAtIntake(WS, [{ documentKey: "doc-h", text }], SHADOW, { store: blind, partitionMaxChars: 1000 });
      expect(done).toMatchObject({ ran: true, complete: true, persisted: true });
      expect(partitionAccounting(data.get(WS)!.ledgers[0]!)).toMatchObject({ held: 0, pending: 0 });
      expect(data.get(WS)!.ledgers).toHaveLength(1);
    });
  });

  describe("concurrent writers (compare-and-swap)", () => {
    /** Every load waits until `writers` calls have loaded: all of them read the same snapshot before any writes. */
    const racing = (store: PartitionStore, writers: number): PartitionStore => {
      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return { load: async (ws) => { const snapshot = await store.load(ws); arrived += 1; if (arrived >= writers) release(); await gate; return snapshot; }, save: store.save };
    };
    const doc = (n: number) => ({ documentKey: `doc-${n}`, text: (n % 2 ? INVOICE_S : CONTRACT_S).repeat(20 + n) });

    it("two compiles that read the same snapshot and save different documents both survive", async () => {
      const { data, held, store } = casStore();
      const shared = racing(store, 2);
      const [a, b] = await Promise.all([organizePartitionedAtIntake(WS, [doc(1)], SHADOW, { store: shared, partitionMaxChars: 1000 }),
        organizePartitionedAtIntake(WS, [doc(2)], SHADOW, { store: shared, partitionMaxChars: 1000 })]);
      expect(a).toMatchObject({ ran: true, persisted: true });
      expect(b).toMatchObject({ ran: true, persisted: true });
      expect(held.conflicts).toBeGreaterThanOrEqual(1);
      expect(data.get(WS)!.ledgers.map((l) => l.documentKey).sort()).toEqual(["doc-1", "doc-2"]);
    });

    it("five writers on one snapshot lose nothing", async () => {
      const { data, store } = casStore();
      const shared = racing(store, 5);
      const outs = await Promise.all([1, 2, 3, 4, 5].map((n) => organizePartitionedAtIntake(WS, [doc(n)], SHADOW, { store: shared, partitionMaxChars: 1000 })));
      expect(outs.every((o) => o.ran && o.persisted)).toBe(true);
      expect(data.get(WS)!.ledgers.map((l) => l.documentKey).sort()).toEqual(["doc-1", "doc-2", "doc-3", "doc-4", "doc-5"]);
    });

    it("the same document written partially and completely at once ends complete, whichever saves first", async () => {
      const { data, store } = casStore();
      const shared = racing(store, 2);
      await Promise.all([organizePartitionedAtIntake(WS, [doc(1)], SHADOW, { store: shared, partitionMaxChars: 1000, maxBatches: 1, batchMaxChars: 2000 }),
        organizePartitionedAtIntake(WS, [doc(1)], SHADOW, { store: shared, partitionMaxChars: 1000 })]);
      const ledgers = data.get(WS)!.ledgers;
      expect(ledgers).toHaveLength(1);
      expect(partitionAccounting(ledgers[0]!)).toMatchObject({ pending: 0, held: 0 });
    });

    it("a store that always reports a conflict ends in not persisted, with the answer intact and the failure logged, never an exception", async () => {
      const { store } = casStore();
      const stuck: PartitionStore = { load: store.load, save: async () => ({ ok: false, reason: "version_conflict" }) };
      const out = await organizePartitionedAtIntake(WS, inputs, SHADOW, { store: stuck, partitionMaxChars: 1000 });
      expect(out).toMatchObject({ ran: true, complete: true, persisted: false });
      expect(out.ran && out.classifications.map((c) => c.status)).toEqual(["accepted", "accepted"]);
      expect(errors.map((l) => JSON.parse(l).code)).toEqual(["LIBRARY_PARTITION_STORE_CONFLICT"]);
    });

    it("on a conflict the more advanced copy of the same ledger wins, whichever side holds it", async () => {
      const big = { documentKey: "doc-big", text: INVOICE_S.repeat(120) };
      const opts = { partitionMaxChars: 1000, maxBatches: 1, batchMaxChars: 2000 };
      const { data, store } = casStore();
      const partial = await organizePartitionedAtIntake(WS, [big], SHADOW, { store, ...opts });
      expect(partial.ran && partial.complete).toBe(false);
      // a writer that read nothing completes the document, then finds the stored (less advanced) copy at save time
      let first = true;
      const stale: PartitionStore = { load: async (ws) => { const snap = await store.load(ws); if (first) { first = false; return null; } return snap; }, save: store.save };
      const done = await organizePartitionedAtIntake(WS, [big], SHADOW, { store: stale, partitionMaxChars: 1000 });
      expect(done).toMatchObject({ ran: true, complete: true, persisted: true });
      expect(partitionAccounting(data.get(WS)!.ledgers[0]!)).toMatchObject({ pending: 0 });
      // and the other way round: a less advanced writer never replaces the more advanced stored copy
      let again = true;
      const stale2: PartitionStore = { load: async (ws) => { const snap = await store.load(ws); if (again) { again = false; return null; } return snap; }, save: store.save };
      await organizePartitionedAtIntake(WS, [big], SHADOW, { store: stale2, ...opts });
      expect(partitionAccounting(data.get(WS)!.ledgers[0]!)).toMatchObject({ pending: 0 });
      expect(data.get(WS)!.ledgers).toHaveLength(1);
    });

    it("a first save races a store that already has data: the saved ledgers are merged, not replaced", async () => {
      const { data, store } = casStore();
      await organizePartitionedAtIntake(WS, [doc(7)], SHADOW, { store, partitionMaxChars: 1000 });
      let first = true;
      const stale: PartitionStore = { load: async (ws) => { const snap = await store.load(ws); if (first) { first = false; return null; } return snap; }, save: store.save };
      const out = await organizePartitionedAtIntake(WS, [doc(8)], SHADOW, { store: stale, partitionMaxChars: 1000 });
      expect(out).toMatchObject({ ran: true, persisted: true });
      expect(data.get(WS)!.ledgers.map((l) => l.documentKey).sort()).toEqual(["doc-7", "doc-8"]);
    });
  });

  it("the compile inputs are byte-identical with the feature off, shadow and on (frozen: any write would throw)", async () => {
    const frozen = deepFreeze(inputs.map((i) => ({ ...i })));
    const before = json(frozen);
    for (const env of [{}, SHADOW, { ...SHADOW, TAVONEL_LIBRARY_ORGANIZE_MODE: "on" }]) {
      await organizePartitionedAtIntake(WS, frozen, env, { partitionMaxChars: 1000 });
      expect(json(frozen)).toBe(before);
    }
  });

  it("the module is not wired into the compile path: collection-compile-run.ts does not reference it (wiring is a recorded request)", () => {
    const source = readFileSync(path.join(import.meta.dirname, "collection-compile-run.ts"), "utf8");
    expect(source).not.toMatch(/library-partition/);
    expect(source).toMatch(/^\s*await organizeLibraryAtIntake\(workspaceId, verifiedInputs, process\.env\);$/m);
  });
});
