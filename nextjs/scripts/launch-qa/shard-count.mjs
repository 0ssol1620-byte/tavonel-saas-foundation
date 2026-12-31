// Fail-closed test-count guard for the sharded Playwright jobs (WO-CI-PAR, review r1 N1).
//
// Playwright 1.62.0 exits 0 for a sharded run that selected zero tests (runner/index.js excludes sharded runs from "No tests
// found"), so a deleted spec or a testIgnore would turn every leg and the aggregate green. Two checks close that:
//   leg  <out.json> <shard> <legs>   reads `playwright test --list --reporter=json --shard=i/N` on stdin; exits 1 when the leg
//                                    lists no tests or the report carries errors; writes {shard, of, tests}.
//   sum  <dir> <legs> <total>        the aggregate: exactly one count file per leg 1..legs, every leg > 0, sum >= total.
// The totals pinned in the workflow are floors: fewer tests than the pin fails (tests were removed or ignored); more passes with a
// notice naming the new count. Raise the pin now and then, because tests added above it could be lost again without failing.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function countListedTests(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.suites)) throw new Error('Playwright --list JSON has no suites.');
  if (Array.isArray(report.errors) && report.errors.length) throw new Error(`Playwright --list reported ${report.errors.length} error(s).`);
  const walk = suites => suites.reduce((sum, suite) => sum
    + (suite.specs ?? []).reduce((n, spec) => n + (Array.isArray(spec.tests) ? spec.tests.length : 0), 0)
    + walk(suite.suites ?? []), 0);
  return walk(report.suites);
}

export function legRecord(report, shard, legs) {
  if (!Number.isInteger(shard) || !Number.isInteger(legs) || shard < 1 || shard > legs) throw new Error('Shard must be 1..legs.');
  const tests = countListedTests(report);
  if (tests < 1) throw new Error(`Shard ${shard}/${legs} lists no tests; an empty leg is a lost test set, not a pass.`);
  return { shard, of: legs, tests };
}

export function sumRecords(records, legs, total) {
  if (!Number.isInteger(legs) || legs < 1 || !Number.isInteger(total) || total < 1) throw new Error('Leg count and pinned total must be positive integers.');
  const seen = new Set();
  let sum = 0;
  for (const record of records) {
    if (!record || record.of !== legs || !Number.isInteger(record.shard) || record.shard < 1 || record.shard > legs
      || !Number.isInteger(record.tests) || record.tests < 1) throw new Error(`Malformed or empty shard count: ${JSON.stringify(record)}`);
    if (seen.has(record.shard)) throw new Error(`Shard ${record.shard} counted twice.`);
    seen.add(record.shard);
    sum += record.tests;
  }
  const missing = Array.from({ length: legs }, (_, i) => i + 1).filter(shard => !seen.has(shard));
  if (missing.length) throw new Error(`Missing shard count(s): ${missing.join(', ')}.`);
  if (sum < total) throw new Error(`Shards list ${sum} tests, expected at least ${total}; tests were removed or ignored, or a shard lost tests.`);
  return sum;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [mode, a, b, c] = process.argv.slice(2);
  try {
    if (mode === 'leg') {
      const record = legRecord(JSON.parse(readFileSync(0, 'utf8')), Number(b), Number(c));
      mkdirSync(dirname(resolve(a)), { recursive: true });
      writeFileSync(a, `${JSON.stringify(record)}\n`);
      console.log(`Shard ${record.shard}/${record.of} lists ${record.tests} tests.`);
    } else if (mode === 'sum') {
      const files = readdirSync(a).filter(name => name.endsWith('.json')).sort();
      const sum = sumRecords(files.map(name => JSON.parse(readFileSync(resolve(a, name), 'utf8'))), Number(b), Number(c));
      console.log(sum > Number(c)
        ? `::notice::All ${b} shards counted: ${sum} tests, above the pinned floor of ${c}. Raise the pin to ${sum} when convenient.`
        : `All ${b} shards counted: ${sum} tests, as pinned.`);
    } else throw new Error('Usage: shard-count.mjs leg <out.json> <shard> <legs> | sum <dir> <legs> <total>');
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
