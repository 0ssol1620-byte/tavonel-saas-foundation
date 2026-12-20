#!/usr/bin/env node
/**
 * Gold QA offline/live regression runner. From nextjs/:
 *
 *   node --experimental-strip-types eval/gold-qa/run_gold_qa.mjs \
 *     --dataset financebench --input C:/Users/yspow/work/tavonel-benchmarks/financebench/subsets/financebench_sample.json \
 *     --predictions predictions.jsonl --out eval/gold-qa/results/financebench.json
 *
 *   TAVONEL_EVAL_WORKSPACE_TOKEN=<redacted> node --experimental-strip-types eval/gold-qa/run_gold_qa.mjs \
 *     --dataset financebench --input ... --live-base-url http://localhost:3000 --collection-id collection-...
 *
 * --dataset accepts financebench, longmemeval, hotpotqa or edgar. Live mode reads --collections in
 * the flat {id: collection} or LongMemEval draft {id: {collection_id}} shape and refuses to start
 * when any selected question has no usable collection. `edgar` is offline dry-run only: pass the
 * pinned eval/edgar_public/manifest.json as --input and an answers.json (or generic predictions)
 * as --predictions; --live-base-url is refused. No filing bytes are read or downloaded.
 *
 * Production is refused unless both --allow-host tavonel.com and --allow-production are named.
 * The token is read from the environment and is never written to a report.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function argumentsNamed(name) {
  return process.argv.flatMap((value, index) => (value === name ? [process.argv[index + 1]] : []));
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function requiredArgument(name) {
  const value = argument(name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function nonNegativeInteger(name, fallback) {
  const raw = argument(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

async function main() {
  await import("../../scripts/router/register-ts-loader.mjs");
  const gold = await import("./gold-qa.ts");

  const dataset = requiredArgument("--dataset");
  if (dataset !== "financebench" && dataset !== "longmemeval" && dataset !== "hotpotqa" && dataset !== "edgar") {
    throw new Error("--dataset must be financebench, longmemeval, hotpotqa, or edgar");
  }
  const inputPath = requiredArgument("--input");
  const inputBytes = readFileSync(inputPath);
  const allQuestions = gold.parseGoldDataset(dataset, inputBytes.toString("utf8"));
  const offset = nonNegativeInteger("--offset", 0);
  const limit = nonNegativeInteger("--limit", allQuestions.length);
  const questions = allQuestions.slice(offset, offset + limit);
  if (questions.length === 0) throw new Error("no gold questions selected");

  const predictionsPath = argument("--predictions");
  const liveBaseUrl = argument("--live-base-url");
  if (dataset === "edgar" && liveBaseUrl) {
    throw new Error("edgar is offline dry-run only; pass --predictions instead of --live-base-url");
  }
  if (Boolean(predictionsPath) === Boolean(liveBaseUrl)) {
    throw new Error("name exactly one of --predictions or --live-base-url");
  }

  let predictions;
  let predictionKind;
  let predictionSha256 = null;
  if (predictionsPath) {
    const predictionBytes = readFileSync(predictionsPath);
    predictionSha256 = sha256(predictionBytes);
    predictions = gold.parseGoldPredictionText(predictionBytes.toString("utf8"));
    predictionKind = "offline";
  } else {
    const collectionsPath = argument("--collections");
    const collections = collectionsPath
      ? gold.parseGoldCollectionMap(JSON.parse(readFileSync(collectionsPath, "utf8")))
      : {};
    const collectionId = argument("--collection-id");
    const answer = gold.createGoldLiveAnswerer({
      baseUrl: liveBaseUrl,
      token: process.env.TAVONEL_EVAL_WORKSPACE_TOKEN,
      collectionId,
      collections,
      allowHosts: argumentsNamed("--allow-host"),
      allowProduction: hasFlag("--allow-production"),
    });
    // Fail before the first paid request when a selected question has no usable collection.
    const misses = gold.unresolvedGoldCollections(questions, collections, collectionId);
    if (misses.length > 0) {
      const preview = misses
        .slice(0, 5)
        .map((miss) => `${miss.id} (${miss.reason}${miss.key ? `: ${miss.key}` : ""})`)
        .join(", ");
      const more = misses.length > 5 ? `, +${misses.length - 5} more` : "";
      throw new Error(`collection mapping incomplete for ${misses.length} question(s): ${preview}${more}`);
    }
    predictions = [];
    for (const question of questions) predictions.push(await answer(question));
    predictionKind = "live";
  }

  const report = gold.buildGoldReport({
    dataset,
    generatedAt: new Date().toISOString(),
    sourcePath: inputPath,
    sourceSha256: sha256(inputBytes),
    predictionKind,
    predictionPath: predictionsPath ?? null,
    predictionSha256,
    questions,
    predictions,
  });

  let regression;
  const baselinePath = argument("--baseline");
  if (baselinePath) {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    if (baseline.schema !== "tavonel.gold_qa_report.v1") throw new Error("--baseline is not a Gold QA report");
    const maxDropRaw = argument("--max-drop");
    regression = gold.compareGoldReports(report, baseline, maxDropRaw === undefined ? 0.02 : Number(maxDropRaw));
  }

  const outPath = argument("--out");
  if (outPath) {
    mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(regression ? { ...report, regression } : report, null, 2)}\n`, { flag: "wx" });
    if (outPath.endsWith(".json")) {
      writeFileSync(outPath.replace(/\.json$/, ".md"), gold.renderGoldMarkdown(report, regression), { flag: "wx" });
    }
  }

  console.log(
    JSON.stringify(
      {
        dataset,
        questions: report.summary.questions,
        correct: report.summary.correct,
        meanTokenF1: report.summary.meanTokenF1,
        evidenceF1: report.summary.evidenceF1,
        missing: report.summary.missing,
        abstained: report.summary.abstained,
        regression: regression ?? null,
        out: outPath ?? null,
      },
      null,
      2,
    ),
  );
  if (regression && regression.failures.length > 0) process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`gold-qa: ${error.message}`);
    process.exitCode = 1;
  });
}
