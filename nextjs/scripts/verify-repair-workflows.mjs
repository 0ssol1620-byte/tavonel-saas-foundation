import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sharedBrowserProjectsMapExcludesExplore, NATIVE_RACE_ADDITIONS, NATIVE_RACE_CONFIG_PATHS, NATIVE_RACE_CHANGED_PATHS, NATIVE_RACE_MAIN_OVERLAYS, NATIVE_RACE_MAIN_OVERLAY_PROVENANCE } from './repair-collector-only.mjs';
import { V34_PROGRAM_AFFECTED_OWNERS, V34_PROGRAM_PENDING_OWNERS, V34_PROGRAM_UNEXECUTED_PATHS, DATABASE_CONTRACT_DATABASE_TESTS, externalCheckClaimFailures, specSelfSkipReason } from './repair-scope.mjs';
import { planBrowserRuns, V34_SELFTEST_WEBKIT_CASE } from './run-repair-check.mjs';
import { PR141_MAIN_MERGE_BCBA_AFFECTED_PATHS, PR141_MAIN_MERGE_BCBA_AFFECTED_UNIT_FILES, PR141_MAIN_MERGE_BCBA_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { CHANGE_NOTIFY_AFFECTED_PATHS, CHANGE_NOTIFY_AFFECTED_UNIT_FILES, CHANGE_NOTIFY_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { AFFECTED_GROUPS, HOME_AFFECTED_BROWSER_FILE, HOME_AFFECTED_PATHS, HOME_AFFECTED_UNIT_FILES, HOME_READER_HEADING_CSS_AFFECTED_PATHS, HOME_READER_HEADING_CSS_AFFECTED_UNIT_FILES, REPAIR_NODE_EVIDENCE_CONTRACT_FILE, REPAIR_NODE_GATE_RECEIPT_CONTRACT_FILE, RECIPE_CONTINUATION_AFFECTED_BROWSER_FILES, RECIPE_CONTINUATION_AFFECTED_PATHS, RECIPE_CONTINUATION_AFFECTED_UNIT_FILES, VITEST_DISCOVERY_CONFIG_PATH, vitestDiscoveryConfigFailures, COMPILE_SOURCE_OBSERVATIONS_AFFECTED_PATHS, COMPILE_SOURCE_OBSERVATIONS_AFFECTED_UNIT_FILES, WORLD_EXPLORER_NAVIGATION_AFFECTED_PATHS, WORLD_EXPLORER_NAVIGATION_AFFECTED_UNIT_FILES, WORLD_VERSION_DIFF_AFFECTED_PATHS, WORLD_VERSION_DIFF_AFFECTED_UNIT_FILES, INTAKE_APPROVAL_ROLLOUT_AFFECTED_PATHS, INTAKE_APPROVAL_ROLLOUT_AFFECTED_UNIT_FILES, SOLUTIONS_PROOF_AFFECTED_PATHS, SOLUTIONS_PROOF_AFFECTED_UNIT_FILES, SOLUTIONS_PROOF_AFFECTED_BROWSER_FILES, EVIDENCE_VIEWER_OVERLAY_AFFECTED_PATHS, EVIDENCE_VIEWER_OVERLAY_AFFECTED_UNIT_FILES, EVIDENCE_VIEWER_OVERLAY_AFFECTED_BROWSER_FILES, LAUNCH_QA_PRODUCT_REPINS_AFFECTED_PATHS, LAUNCH_QA_PRODUCT_REPINS_AFFECTED_UNIT_FILES, LAUNCH_QA_PRODUCT_REPINS_AFFECTED_BROWSER_FILES, PAPER_PRODUCT_ROUTE_CSS_AFFECTED_PATHS, PAPER_PRODUCT_ROUTE_CSS_AFFECTED_UNIT_FILES, PAPER_PRODUCT_ROUTE_CSS_AFFECTED_BROWSER_FILES, FIX_ROUND_3_AFFECTED_PATHS, FIX_ROUND_3_AFFECTED_UNIT_FILES, FIX_ROUND_3_AFFECTED_BROWSER_FILES, FIX_ROUND_4_AFFECTED_PATHS, FIX_ROUND_4_AFFECTED_UNIT_FILES, PR151_SERVICE_TRUTH_AFFECTED_PATHS, PR151_SERVICE_TRUTH_AFFECTED_UNIT_FILES, OCR_PAGES_INCOMPLETE_AFFECTED_PATHS, OCR_PAGES_INCOMPLETE_AFFECTED_UNIT_FILES, BENCHMARKS_PATH_MASK_AFFECTED_PATHS, BENCHMARKS_PATH_MASK_AFFECTED_UNIT_FILES, ENABLEMENT_AFFECTED_PATHS, ENABLEMENT_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { REMOTE_MCP_AFFECTED_PATHS, REMOTE_MCP_AFFECTED_UNIT_FILES, REMOTE_MCP_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { GDP_PDF_RUNS_AFFECTED_PATHS, GDP_PDF_RUNS_AFFECTED_UNIT_FILES, GDP_PDF_RUNS_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { PACKET_DELIVERY_AFFECTED_PATHS, PACKET_DELIVERY_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { LIBRARY_DEDUP_AFFECTED_PATHS, LIBRARY_DEDUP_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { CONVERSION_PUBLIC_AFFECTED_PATHS, CONVERSION_PUBLIC_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { LIBRARY_ORGANIZE_B2_AFFECTED_PATHS, LIBRARY_ORGANIZE_B2_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { W2_D_INTAKE_STAGE1_AFFECTED_PATHS, W2_D_INTAKE_STAGE1_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { COMPILER_RELEASE_AFFECTED_PATHS, COMPILER_RELEASE_AFFECTED_UNIT_FILES, COMPILER_RELEASE_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { SITE_POLISH_AFFECTED_PATHS, SITE_POLISH_AFFECTED_UNIT_FILES, SITE_POLISH_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { LEGAL_SEMICOLONS_STATUS_AFFECTED_PATHS, LEGAL_SEMICOLONS_STATUS_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { OVERLAP_AUDIT_AFFECTED_PATHS, OVERLAP_AUDIT_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { GATE_RELEASE_CONTINUITY_AFFECTED_PATHS, GATE_RELEASE_CONTINUITY_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { HOME_FILM_RERECORD_AFFECTED_PATHS, HOME_FILM_RERECORD_AFFECTED_UNIT_FILES, HOME_FILM_RERECORD_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { CONSENT_POSTER_AFFECTED_PATHS, CONSENT_POSTER_AFFECTED_UNIT_FILES, CONSENT_POSTER_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { VISUALS_AFFECTED_PATHS, VISUALS_AFFECTED_UNIT_FILES, VISUALS_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_PATHS, OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { W1_TRIAL_OPS_AFFECTED_PATHS, W1_TRIAL_OPS_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { ASK_ANSWERABILITY_E2_AFFECTED_PATHS, ASK_ANSWERABILITY_E2_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { UX_BILLING_CHECKOUT_AFFECTED_PATHS, UX_BILLING_CHECKOUT_AFFECTED_UNIT_FILES, UX_BILLING_CHECKOUT_AFFECTED_BROWSER_FILES, TABLE_READ_INTAKE_CEILING_AFFECTED_PATHS, TABLE_READ_INTAKE_CEILING_AFFECTED_UNIT_FILES, SPECIMEN_STRIP_AFFECTED_PATHS, SPECIMEN_STRIP_AFFECTED_UNIT_FILES, SPECIMEN_STRIP_AFFECTED_BROWSER_FILES, LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_PATHS, LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_UNIT_FILES, PUBLIC_MARKETING_AFFECTED_BROWSER_FILES, MARKETING_TOOLING_POSTIMAGES, G1_COPY_TRUTH_AFFECTED_PATHS, G1_COPY_TRUTH_AFFECTED_UNIT_FILES, G1_COPY_TRUTH_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { GLOBAL_EXPOSURE_AFFECTED_PATHS, GLOBAL_EXPOSURE_AFFECTED_UNIT_FILES, GLOBAL_EXPOSURE_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { ENABLEMENT_AFFECTED_BROWSER_FILES, P4_FOLLOWUPS_AFFECTED_PATHS, P4_FOLLOWUPS_AFFECTED_UNIT_FILES, P4_FOLLOWUPS_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { LEGAL_SEMICOLONS_AFFECTED_PATHS, LEGAL_SEMICOLONS_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { OPS_BACKLOG_SLI_AFFECTED_PATHS, OPS_BACKLOG_SLI_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { PROCESSING_GA_AFFECTED_PATHS, PROCESSING_GA_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { TRIAL_TO_PAID_AFFECTED_PATHS, TRIAL_TO_PAID_AFFECTED_UNIT_FILES, TRIAL_TO_PAID_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { SLI_ALERT_NOISE_AFFECTED_PATHS, SLI_ALERT_NOISE_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { ONE_STEP_BUY_AFFECTED_PATHS, ONE_STEP_BUY_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { TRUST_COPY_AFFECTED_PATHS, TRUST_COPY_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { HERO_COMPILE_TABS_AFFECTED_PATHS, HERO_COMPILE_TABS_AFFECTED_UNIT_FILES, HERO_COMPILE_TABS_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { CONNECTORS_DEVELOPER_AFFECTED_PATHS, CONNECTORS_DEVELOPER_AFFECTED_UNIT_FILES, CONNECTORS_DEVELOPER_AFFECTED_BROWSER_FILES } from './repair-scope.mjs';
import { REVOKE_NOT_PLAN_GATED_AFFECTED_PATHS, REVOKE_NOT_PLAN_GATED_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { SOURCE_ORIGIN_UNPROVEN_AFFECTED_PATHS, SOURCE_ORIGIN_UNPROVEN_AFFECTED_UNIT_FILES } from './repair-scope.mjs';
import { WORLD_READ_CAP_AFFECTED_PATHS, WORLD_READ_CAP_AFFECTED_UNIT_FILES } from './repair-scope.mjs';

const repo = resolve(process.cwd(), '..');
const ci = readFileSync(resolve(repo, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const launch = readFileSync(resolve(repo, '.github/workflows/launch-qa.yml'), 'utf8').replace(/\r\n/g, '\n');
const repair = readFileSync(resolve(repo, '.github/workflows/repair-scope.yml'), 'utf8').replace(/\r\n/g, '\n');
const dbRehearsal = readFileSync(resolve(repo, '.github/workflows/db-rehearsal.yml'), 'utf8').replace(/\r\n/g, '\n');
const runner = readFileSync(resolve(repo, 'nextjs/scripts/run-repair-check.mjs'), 'utf8');
const planner = readFileSync(resolve(repo, 'nextjs/scripts/repair-scope.mjs'), 'utf8');
const scopedVitest = readFileSync(resolve(repo, 'nextjs/vitest.repair-scope.config.ts'), 'utf8');
const asyncScopedVitest = readFileSync(resolve(repo, 'nextjs/vitest.repair-scope.async.config.ts'), 'utf8');
const globalVitest = readFileSync(resolve(repo, 'nextjs/vitest.config.ts'), 'utf8');
const reportValidator = readFileSync(resolve(repo, 'nextjs/scripts/repair-test-report.mjs'), 'utf8');
const collectorVerifier = readFileSync(resolve(repo, 'nextjs/scripts/repair-collector-only.mjs'), 'utf8');
const knownRepair = readFileSync(resolve(repo, 'nextjs/scripts/repair-known-regression.mjs'), 'utf8');
const nativeRaceWorkflow = readFileSync(resolve(repo, '.github/workflows/native-world-race.yml'), 'utf8').replace(/\r\n/g, '\n');const repairFixture = JSON.parse(readFileSync(resolve(repo, 'nextjs/scripts/fixtures/current-foundation-residual-workflow-paths.json'), 'utf8'));
const branches = [
  'main',
  'codex/gate-acl-integration-20260927',
  'codex/gate-lifecycle-integration-20260927',
  'codex/operations-integration-20260830',
  'codex/site-truth-integration-20260924',
  'codex/tavonel-foundation-p0p2-integration',
];
const assert = (condition, message) => { if (!condition) throw new Error(message); };
// The single-line `if:` of a named step inside one job body.
const conditionForStepIn = (job, name) => {
  const start = job.indexOf(`- name: ${name}`);
  assert(start >= 0, `Repair workflow step is missing: ${name}`);
  const next = job.indexOf('\n      - ', start + 1);
  const match = job.slice(start, next < 0 ? undefined : next).match(/\n        if: (.+)\n/);
  assert(match, `${name}: expected a step condition`);
  return match[1].trim();
};
assert(planner.includes("PUBLIC_UI_REPAIR_PREDECESSOR_SHA = '3a5be63e0901f9f1972f6793cac7891bf064af9e'") && planner.includes('PUBLIC_UI_REPAIR_BLOBS = Object.freeze('), 'public repair must bind the exact four-file predecessor/candidate stack');
assert(planner.includes('verifyPublicUiRepairScopeEvidence') && planner.includes('publicUiRepairVerification?.eligible && Object.hasOwn(PUBLIC_UI_REPAIR_BLOBS, path)'), 'public repair variants require a complete exact proof while original editorial pins remain unchanged');
for (const digest of ['58761db3c41e01580f5f015544ce6d17a3900768', 'ab36bbc3203687bd0eca10043207f6557aaec228', 'b3fbdaf6643fe3f5e781d76fd4f5bbf903694a43', 'e1cc943ced58cb6a0a24f9ca2ad79a818f670281']) assert(planner.includes(digest), 'public repair missing exact source binding: ' + digest);
assert(planner.includes("WORKSPACE_INTAKE_LAYOUT_PREDECESSOR_SHA = '3a5be63e0901f9f1972f6793cac7891bf064af9e'") && planner.includes('WORKSPACE_INTAKE_LAYOUT_BLOBS = Object.freeze('), 'workspace layout must bind the exact predecessor and all four reviewed source blobs');
assert(planner.includes('workspaceIntakeLayoutVerification?.eligible') && planner.includes('WORKSPACE_INTAKE_LAYOUT_TRIGGER_PATHS'), 'workspace layout admission and mounted-audit override must require a complete exact proof');
assert(runner.includes("['e2e/workspace-intake-layout.spec.ts', ['1440']]") && runner.includes("['e2e/workspace-intake-triage.spec.ts', ['audit']]"), 'isolated intake layout must use numeric 1440 while mounted intake stays in audit');
assert(runner.includes('readAndValidatePlaywrightReport(reportPath') && runner.includes('matches.length !== 1'), 'mounted collection must validate the report and reject duplicate/missing exact attachments');
const mountedUploadStart = repair.indexOf('- name: Upload only the four named synthetic mounted intake preflight capture pairs');
const mountedUpload = repair.slice(mountedUploadStart, repair.indexOf('- name: Require screenshots for the exact paired public UI candidate', mountedUploadStart));
assert(mountedUploadStart >= 0 && mountedUpload.includes('retention-days: 3') && mountedUpload.includes('if-no-files-found: error'), 'mounted capture upload must be bounded and required');
const mountedPaths = [...mountedUpload.matchAll(/^            (nextjs\/test-results\/[^\r\n]+)\r?$/gm)].map(match => match[1]);
const mountedExpected = ['review-1440x900', 'review-390x844', 'receipt-1440x900', 'receipt-390x844'].flatMap(suffix => ['png', 'json'].map(extension => `nextjs/test-results/repair-scope-intake-mounted/intake-mounted-${suffix}.${extension}`));
assert(JSON.stringify(mountedPaths.sort()) === JSON.stringify(mountedExpected.sort()), 'upload must include only the four explicit mounted PNG/geometry pairs; no isolated images or reports');
assert(repair.includes('WORKSPACE_INTAKE_CAPTURE_RESULT: ${{ steps.workspace-intake-captures.outcome }}'), 'mounted capture gate must consume the actual step outcome without a success fallback');
const assertFullEvents = (workflow, name) => {
  // main's event set: every PR event (no types filter), pushes to main and the named integration branches, and manual runs.
  // WO-CI-PARALLEL-1: no push trigger for agent/** or codex/** globs. A lane branch with a PR ran every job twice on one head
  // (push + pull_request), and release evidence cites the pull_request run only, so the push run was pure duplicate.
  assert(/\n  pull_request:\n  push:\n/.test(workflow) && !/pull_request:\n\s+types:/.test(workflow), `${name}: full PR run must run on every PR event, not a narrowed types list`);
  assert(!/^\s*-\s*["']?(?:agent|codex)\/\*\*["']?\s*$/m.test(workflow), `${name}: a lane-branch push glob duplicates the pull_request run`);
  assert(workflow.includes('workflow_dispatch:'), `${name}: manual full run is missing`);
  for (const branch of branches) assert(workflow.includes(`- ${branch}`), `${name}: missing actual integration branch ${branch}`);
};

assertFullEvents(ci, 'CI');
assertFullEvents(launch, 'Launch QA');
// WO-CI-PARALLEL-1: one concurrency rule for every workflow that runs on both pull_request and push to main. A newer push to a PR
// cancels that PR's older run; any other event is grouped by its own run id, so a main, release-gate or dispatched evidence run is
// never cancelled, and never replaced while pending (a shared `github.ref` group did both: Launch QA on main 42830308895 and
// 42811449081 were cancelled by the next main push).
// Review r1 N3: only a first attempt cancels (`github.run_attempt == 1`). A re-run of an older head's run (attempt 2 and up) joins the
// group as pending instead of cancelling the current head's in-flight run; the next push still cancels it.
{
  const block = "\nconcurrency:\n"
    + "  # A newer push to the same pull request supersedes its older run. Every other event (a push to main or an\n"
    + "  # integration branch, a manual or scheduled run) gets a group of its own run id, so no main, release-gate or\n"
    + "  # dispatched evidence run is ever cancelled or replaced while pending (WO-CI-PARALLEL-1).\n"
    + "  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}\n"
    + "  cancel-in-progress: ${{ github.event_name == 'pull_request' && github.run_attempt == 1 }}\n";
  const read = file => readFileSync(resolve(repo, '.github/workflows', file), 'utf8').replace(/\r\n/g, '\n');
  for (const [file, text] of [['ci.yml', ci], ['launch-qa.yml', launch], ['db-rehearsal.yml', dbRehearsal], ...['malware-scan-qualification.yml', 'codeql.yml', 'foundation-ocr-cpu-raster.yml'].map(f => [f, read(f)])]) {
    assert(text.split(block).length === 2 && (text.match(/^concurrency:/gm) ?? []).length === 1, `${file}: concurrency must be exactly the PR-only-cancel block`);
    assert(!/^\s*-\s*["']?(?:agent|codex)\/\*\*["']?\s*$/m.test(text) && !/branches: \[[^\]]*(?:agent|codex)\/\*\*/.test(text), `${file}: a lane-branch push glob duplicates the pull_request run`);
  }
}
for (const job of ['  root:', '  nextjs:']) assert(ci.includes(job), `CI full job context changed: ${job.trim()}`);
// WO-CI-PAR-1: CI's independent gates run as parallel jobs, and the two required status names `root` and `nextjs` are the final
// aggregate jobs, so a failure anywhere still fails them. Reviewed shape: no job may hide a failure, and the split commands together
// must remain exactly `pnpm check`.
{
  const jobsAt = ci.indexOf('\njobs:\n'), jobsText = ci.slice(jobsAt);
  assert(jobsAt > 0, 'CI has no jobs key');
  const jobIds = [...jobsText.matchAll(/^  ([a-z][a-z0-9-]*):\n/gm)].map(match => match[1]);
  const block = id => { const at = jobsText.indexOf(`\n  ${id}:\n`); assert(at >= 0, `CI job ${id} is missing`); const next = jobsText.slice(at + 1).search(/\n  [a-z][a-z0-9-]*:\n/); return jobsText.slice(at, next < 0 ? undefined : at + 2 + next); };
  assert(jobIds.join() === 'root-types,root-tests,root-cdr-worker,root,nextjs-secrets,nextjs-types,nextjs-lint,nextjs,nextjs-build,nextjs-gate', `CI job set changed: ${jobIds.join()}`);
  assert(!/continue-on-error/.test(ci.replace(/^\s*#.*$/gm, '')), 'CI must never use continue-on-error');
  // The aggregates: `root` keeps its id and name, `nextjs-gate` takes the display name `nextjs`; each needs every gate of its tree and requires `success`.
  const gateDefinitions = [['root', null, ['root-types', 'root-tests', 'root-cdr-worker']], ['nextjs-gate', 'nextjs', ['nextjs-secrets', 'nextjs-types', 'nextjs-lint', 'nextjs', 'nextjs-build']]];
  for (const [id, name, needs] of gateDefinitions) {
    const gate = block(id);
    assert(gate.includes(`\n    if: always()\n    needs: [${needs.join(', ')}]\n`), `CI aggregate ${id} must run always and need exactly ${needs.join(', ')}`);
    assert(name === null ? !gate.includes('\n    name:') : gate.includes(`\n    name: ${name}\n`), `CI aggregate ${id} changed its required status name`);
    for (const need of needs) assert(gate.includes(`\n          test "\${{ needs.${need}.result }}" = "success"\n`), `CI aggregate ${id} no longer requires ${need} to be success`);
    assert((gate.match(/test "/g) ?? []).length === needs.length, `CI aggregate ${id} checks a job it does not need`);
  }
  // Only the two aggregates are named root or nextjs; the test job that holds `pnpm test` keeps the id `nextjs` the Repair claim reads.
  assert(block('nextjs').includes('\n    name: nextjs-tests\n') && /\n      - run: pnpm test\n/.test(block('nextjs')), 'the nextjs-tests job (id nextjs) must run pnpm test');
  for (const id of jobIds.filter(id => !['root', 'nextjs-gate'].includes(id))) assert(!/\n    (?:if|needs):/.test(block(id)), `CI job ${id} must start immediately and unconditionally`);
  assert(/\n      - run: pnpm check\n/.test(block('root-types')) && /\n      - run: pnpm test\n/.test(block('root-tests')) && block('root-cdr-worker').includes('npm test\n          node node_modules/typescript/bin/tsc --noEmit'), 'root gates changed');
  // The nextjs commands together are exactly `pnpm check`: package.json's script is the sum of the split steps.
  const nextPackage = JSON.parse(readFileSync(resolve(repo, 'nextjs/package.json'), 'utf8'));
  assert(nextPackage.scripts.check === 'pnpm brand:verify && node scripts/check-type-floor.mjs && tsc --noEmit && eslint app components lib' && nextPackage.scripts.lint === 'eslint app components lib',
    'nextjs `pnpm check` changed: update the split CI jobs (nextjs-types, nextjs-lint) in the same change');
  assert(/\n      - run: pnpm brand:verify\n      - run: node scripts\/check-type-floor\.mjs\n      - run: pnpm exec tsc --noEmit\n/.test(block('nextjs-types')) && /\n      - run: pnpm lint\n/.test(block('nextjs-lint')) && /\n      - run: pnpm scan:secrets\n/.test(block('nextjs-secrets')) && /\n      - run: pnpm exec next build\n/.test(block('nextjs-build')), 'nextjs split gates changed');
  // Launch QA: the install and check job no longer gates the browser, product, Lighthouse and V34 jobs, and the Launch gate still needs all five.
  assert(!/\n    needs: preflight\n/.test(launch), 'Launch QA jobs must not wait for preflight: a red check would hide every later result');
}
for (const full of [
  'Browser QA (${{ matrix.browser }})', 'Product QA (widths + reduced motion + audit)',
  'Lighthouse budgets', 'V34 matrix (chromium, drawer pass)', 'Launch gate',
]) assert(launch.includes(full), `Launch QA full check context missing: ${full}`);
// The Launch gate needs every launch job, the V34 matrix (WO-CI-9) included, and requires each one's success.
{
  const gate = launch.slice(launch.indexOf('\n  launch-gate:\n'));
  assert(launch.indexOf('\n  launch-gate:\n') > 0 && gate.includes('\n    needs: [preflight, browser-qa, product-qa, lighthouse, v34-matrix]\n') && (launch.match(/needs: \[preflight, browser-qa, product-qa, lighthouse/g) ?? []).length === 1,
    'Launch gate final dependency set changed');
  for (const job of ['preflight', 'browser-qa', 'product-qa', 'lighthouse', 'v34-matrix']) {
    assert(gate.includes(`\n          test "\${{ needs.${job}.result }}" = "success"\n`), `Launch gate no longer checks needs.${job}.result`);
  }
}
// WO-CI-PAR: Product QA (six legs) and the V34 matrix (three) run as \`--shard=i/N\` legs. The job ids and display names the Launch gate, the
// runbooks and the release row cite stay on the aggregate jobs, which fail unless every leg succeeded (\`if: always()\` and an explicit
// success test: a cancelled, skipped or missing leg is not success). The shard list is the complete partition 1..N and the step's
// \`--shard=\${{matrix.shard}}/N\` names the same N; repair-scope.mjs reads both together before it accepts an external check claim.
// No leg may continue on error, and no step adds retries beyond the config's own.
{
  const jobText = id => {
    const start = launch.indexOf('\n  ' + id + ':\n');
    assert(start >= 0 && launch.indexOf('\n  ' + id + ':\n', start + 1) < 0, 'Launch QA job ' + id + ' must appear exactly once');
    const rest = launch.slice(start + 1), end = rest.slice(1).search(/\n  [A-Za-z0-9_-]+:\n/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  };
  assert(!/continue-on-error/.test(launch), 'Launch QA must not continue on error in any job or step');
  // [aggregate, leg job, legs, display name, pinned total of listed tests]. PR #315 moves the pins to 4,591 and 476: the Home bands spec lists 16 tests in the four width projects of the Product QA set (4,575 before), and the /compare route adds 12 to the V34 matrix (464 before). Earlier pins: 4,559 (4,555 on main ac1c802e plus the 4 the V36 UI World lens ontology-card test lists in the Product QA project set, PR #294; before that 4,523 on main aee8e2ed plus the 32 the connect-agent spec lists, as the six legs reported on run 47606107977; before that 4,503 on main b00bae2a plus the 20 tests the docs UI train #267 lists; 4,491 on main ef8e2ccc before INTAKE-1's 12) and 464 are `playwright test --list` on main ef8e2ccc for the
  // 2026-12-26 (s56 PR-G): pins are 4556 and 434; the routes that answer 301 dropped their per-route tests (4659 and 478 before).
  // 2026-12-31: 4552, PR #796 adds 4 tests (reopened consent bar / /pricing reservation copy) on top of 4548.
  // 2026-12-29: 4548, #753 (audit P1-01) draws the consent bar on load, so e2e/marketing-consent.spec.ts drops its 4 scroll/8 s reveal tests (11 listed per project become 7) across the four width projects of the Product QA set: 16 fewer (4564 before).
  // 2026-12-26: the Product QA pin is 4564; PR #711's v13.9.2 home hero film adds 2 tests in e2e/home-bands.spec.ts across the four projects of the Product QA set (1440, 390, 360, reduced-motion) = 8 (4556 on main after s56 PR-G).
  // 2026-12-24: the V34 matrix pin is 445; the header's More menu is gone, and with it its 31 per-route tests (476 before).
  // 2026-12-26: 478, the three s56 journal article routes add 11 tests each to the V34 matrix (445 before).
  // 2026-12-27: 445, the NASA R30 journal route adds 11 tests to the V34 matrix (434 before).
  // Product QA project set and the two V34 projects; each pin is a floor (shard-count.mjs), raised here and in the workflow together.
  for (const [aggregate, shard, total, display, tests] of [['product-qa', 'product-qa-shard', 6, 'Product QA (widths + reduced motion + audit)', 4552], ['v34-matrix', 'v34-matrix-shard', 3, 'V34 matrix (chromium, drawer pass)', 445]]) {
    const gateText = jobText(aggregate), legText = jobText(shard), legs = Array.from({ length: total }, (_, index) => index + 1).join(', ');
    assert(gateText.includes('\n    name: ' + display + '\n') && gateText.includes('\n    if: always()\n') && gateText.includes('\n    needs: [' + shard + ']\n')
      && gateText.includes('\n        run: test "\${{ needs.' + shard + '.result }}" = "success"\n') && (gateText.match(/\n\s+run:/g) ?? []).length === 2 && !/continue-on-error/.test(gateText),
    'Launch QA ' + aggregate + ' must stay the aggregate of ' + shard + ': its name, if: always(), needs and the success test');
    // Playwright 1.62 exits 0 for a shard that selected zero tests, so the aggregate also sums the legs' listed-test counts (review r1 N1).
    assert(gateText.indexOf('Require every') < gateText.indexOf('shard-count.mjs sum') && (gateText.match(/shard-count\.mjs sum/g) ?? []).length === 1
      && gateText.includes('\n        run: node nextjs/scripts/launch-qa/shard-count.mjs sum shard-counts ' + total + ' ' + tests + '\n')
      && gateText.includes('\n          pattern: ' + aggregate + '-count-*\n') && gateText.includes('\n          merge-multiple: true\n') && gateText.includes('\n          path: shard-counts\n')
      && gateText.includes('\n          sparse-checkout: nextjs/scripts/launch-qa\n') && (gateText.match(/\n\s+- uses:/g) ?? []).length === 2,
    'Launch QA ' + aggregate + " must sum the legs' test counts and fail unless every one of " + total + ' legs counted and the sum is at least the pinned ' + tests);
    // Each leg lists the tests it is about to run (the run step's own projects and shard token) and uploads the count the aggregate sums.
    const projectsOf = command => [...command.matchAll(/--project=([A-Za-z0-9_-]+)/g)].map(match => match[1]).sort().join(',');
    const listStep = legText.match(/\n {10}((?:[A-Z0-9_]+=[^ \n]+ )*)pnpm exec playwright test --list --reporter=json( [^\n]*) --shard=\${{matrix\.shard}}\/(\d+) > \/tmp\/leg-list\.json\n {10}node scripts\/launch-qa\/shard-count\.mjs leg shard-counts\/([a-z0-9-]+)-\${{matrix\.shard}}\.json \${{matrix\.shard}} (\d+) < \/tmp\/leg-list\.json\n/);
    const runStep = legText.match(/\n {8}run: (?:>-\n {10})?(pnpm exec playwright test(?![^\n]*--list)(?:[^\n]|\n {10})*)\n/);
    // The V34 row set depends on two variables, so the list step carries exactly the run step's values inline (and the run step still has them).
    assert(listStep && runStep && listStep[3] === String(total) && listStep[5] === String(total) && listStep[4] === aggregate
      && listStep[1] === (aggregate === 'v34-matrix' ? 'V34_RELEASE=live V34_WIDTHS=390,412,1440 ' : '')
      && (aggregate !== 'v34-matrix' || (legText.includes('\n          V34_RELEASE: live\n') && legText.includes('\n          V34_WIDTHS: 390,412,1440\n')))
      && projectsOf(listStep[2]) === projectsOf(runStep[1]) && projectsOf(runStep[1]) !== '' && (legText.match(/playwright test --list/g) ?? []).length === 1
      && legText.indexOf('playwright test --list') < legText.indexOf(runStep[1]),
    'Launch QA ' + shard + " must list its own tests (the run step's projects, the same shard count) before running them, and refuse an empty leg");
    assert(legText.includes('\n          name: ' + aggregate + '-count-${{ matrix.shard }}\n          path: nextjs/shard-counts/' + aggregate + '-${{ matrix.shard }}.json\n          if-no-files-found: error\n'),
      'Launch QA ' + shard + ' must upload its test count and fail when the file is missing');
    assert(legText.includes('\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: [' + legs + ']\n') && legText.includes('\n    name: ' + (aggregate === 'product-qa' ? 'Product QA' : 'V34 matrix') + ' shard \${{ matrix.shard }}/' + total + '\n')
      && legText.includes('--shard=\${{matrix.shard}}/' + total) && (legText.match(/--shard=/g) ?? []).length === 2 && !legText.includes('\n    if:'),
    'Launch QA ' + shard + ' must be the complete shard list 1..' + total + ' (fail-fast false), its step must name the same count, and the leg must not be conditional');
    // Shard sizes (PWTEST_SHARD_WEIGHTS, one positive whole number per leg): any list covers every test once, but a list of the wrong length makes
    // Playwright throw and a zero leaves a leg with nothing, so the count is pinned here and the sizes themselves are a tuning knob.
    const weights = /\n {6}PWTEST_SHARD_WEIGHTS: "([0-9:]+)"\n/.exec(legText)?.[1].split(':') ?? [];
    assert(weights.length === total && weights.every(weight => /^[1-9][0-9]*$/.test(weight)) && (legText.match(/^ *PWTEST_SHARD_WEIGHTS:/gm) ?? []).length === 1,
      'Launch QA ' + shard + ' must carry one positive shard weight per leg (' + total + ')');
  }
}
// WO-CI-39: every Playwright install in Launch QA restores the browsers and apt's archives first and keeps apt's downloads in the
// cached directory. browser-qa and lighthouse installed uncached until this pin. On run 44245837641, webkit's uncached apt download
// ran until the 20-minute job timeout cancelled the job, and the job had to be re-run.
{
  const jobs = launch.slice(launch.indexOf('\njobs:\n') + 1).split(/\n(?=  [A-Za-z0-9_-]+:\n)/).slice(1).map(text => ({ name: text.slice(2, text.indexOf(':')), text }));
  // Any line outside a comment that runs `playwright install`, however it is spelled (pnpm exec, npx, a `- run:` line).
  const install = /\n[ -]*(?:run: )?[^\n#]*\bplaywright install\b/g, installing = jobs.filter(job => job.text.match(install));
  for (const name of ['browser-qa', 'product-qa-shard', 'lighthouse', 'v34-matrix-shard']) assert(installing.some(job => job.name === name), `Launch QA ${name} no longer installs Playwright browsers where this pin reads it`);
  for (const { name, text } of installing) {
    const restore = text.indexOf('\n        uses: actions/cache@v4\n'), keep = text.indexOf('APT::Keep-Downloaded-Packages "true"');
    const cached = restore >= 0 ? text.slice(restore, text.indexOf('\n      - ', restore + 1)) : '';
    assert(cached.includes('\n            ~/.cache/ms-playwright\n') && cached.includes('\n            ~/.cache/apt-archives/*.deb\n') && keep > restore
      && [...text.matchAll(install)].every(match => match.index > keep),
    `Launch QA ${name}: a Playwright install runs before the browser and apt-archive cache is restored and apt keeps its downloads there`);
  }
}
assert(/pull_request:\n\s+types: \[opened, synchronize, reopened\]/.test(repair), 'repair event set changed');
assert(repair.includes('name: Repair scope validation'), 'repair check must remain distinct');
assert(repair.includes('run: node scripts/repair-collector-only.mjs plan'), 'Repair must independently verify collector eligibility before narrowing');
assert(dbRehearsal.includes('run: node nextjs/scripts/repair-collector-only.mjs eligibility') && dbRehearsal.includes('needs: [collector-only-eligibility]'), 'DB must independently verify source and prior evidence');
const nativeDbBody=dbRehearsal.slice(dbRehearsal.indexOf('\n  db-rehearsal:\n'),dbRehearsal.indexOf('\n  real-auth-journey:\n'));
const affectedDbBody=dbRehearsal.slice(dbRehearsal.indexOf('\n  affected-db-rehearsal:\n'),dbRehearsal.indexOf('\n  browser-storage-transport:\n'));
const dropboxRace=readFileSync(resolve(repo,'nextjs/scripts/db/dropbox-source-stream-race.mjs'),'utf8');
const dropboxRaceTests=readFileSync(resolve(repo,'nextjs/scripts/db/dropbox-source-stream-race.test.mjs'),'utf8');
assert(affectedDbBody.includes('AFFECTED_REQUESTED_HEAD')&&affectedDbBody.includes('ref: ${{ github.event.pull_request.head.sha || github.sha }}')&&
  affectedDbBody.includes('AFFECTED_DATABASE_TESTS')&&affectedDbBody.includes('supabase db start')&&affectedDbBody.includes('supabase test db')&&
  affectedDbBody.includes('Run only the database fixtures selected by the affected plan')&&affectedDbBody.includes('node nextjs/scripts/db/dropbox-source-stream-race.mjs')&&
  !affectedDbBody.includes('supabase test db\n          supabase test db')&&
  dropboxRace.includes('pg_catalog.pg_stat_activity')&&dropboxRace.includes('pg_blocking_pids(pid)::text')&&dropboxRace.includes('blocked.includes(Number(holderPid))')&&
  dropboxRace.includes('DROPBOX_SOURCE_STREAM_CONFLICT')&&dropboxRaceTests.includes('safely quotes target JSON')&&dropboxRaceTests.includes('parent release and cleanup'),
  'affected DB lane must bind current head, apply full migrations once and run only selected pgTAP fixtures with observed two-session exclusion');
const nativeDbCondition=nativeDbBody.match(/    if: >-\n([\s\S]*?)    runs-on:/)?.[1]?.replace(/\s+/g,' ').trim();
assert(nativeDbCondition==="always() && needs.collector-only-eligibility.result == 'success' && ((needs.collector-only-eligibility.outputs.native_database == 'true' && needs.collector-only-eligibility.outputs.intended == 'true' && needs.collector-only-eligibility.outputs.eligible == 'false') || (needs.collector-only-eligibility.outputs.native_database == 'false' && needs.collector-only-eligibility.outputs.intended == 'false' && needs.collector-only-eligibility.outputs.eligible == 'false'))", 'DB requires an exact native fresh-execution or a normal decision, and an affected pull request runs the full job beside its selected-fixture lane (review 3, CI-TI-2)');
// WO-CI-7 round 8: the stage rollback rehearsal is a job of its own, last in the file, gated exactly as db-rehearsal is. It pairs every
// migration after the pinned production boundary with exactly one draft, applies them all, runs the drafts newest-first (deleting each
// tracker row as the drafts' headers tell the operator to), and fails on any fingerprint line but the four rollback-20261117120000 keeps.
// Round 8 closing: the last step resets the local database and the fingerprint must equal the released one. It no longer re-applies
// the migrations onto the rolled-back schema: 20261117120000 cannot apply there by design (its draft keeps the meter's check
// constraints, the migration adds them unguarded, and its header says a re-release is a new migration version), so a re-apply step
// could only fail. Any `supabase migration up` in this job is refused, and the reset must come after the four-row check. No push, no secret.
// Every fingerprint is written sorted (LC_ALL=C sort): catalog-fingerprints.sql orders by (kind, object) only, and its UNION types the
// object column as a 63-byte name, so the two reserve_foundation_intake_admission overloads share one key at head and their order is
// not defined; an unsorted fingerprint could differ from itself. No fingerprint in the job may be written unsorted.
const rollbackBody=dbRehearsal.slice(dbRehearsal.indexOf('\n  stage-rollback-rehearsal:\n'));
const rollbackFourRows=rollbackBody.indexOf('test "$(wc -l < rollback-fingerprints/rolled-back.diff)" -eq 4');
const rollbackFinalReset=rollbackBody.indexOf('supabase db reset\n          fingerprint reset\n          diff rollback-fingerprints/released.tsv rollback-fingerprints/reset.tsv\n');
const rollbackCondition=rollbackBody.match(/    if: >-\n([\s\S]*?)    runs-on:/)?.[1]?.replace(/\s+/g,' ').trim();
assert(dbRehearsal.indexOf('\n  stage-rollback-rehearsal:\n')>dbRehearsal.indexOf('\n  browser-storage-transport:\n')&&rollbackCondition===nativeDbCondition
  &&rollbackBody.includes('needs: [collector-only-eligibility]')&&rollbackBody.includes('ROLLBACK_BOUNDARY: "20261110040000"')
  &&rollbackBody.includes('drafts=(supabase/drafts/rollback-"$version"-*.sql)')&&rollbackBody.includes('if [ "${#drafts[@]}" -ne 1 ]; then')
  &&rollbackBody.includes('mapfile -t pairs < <(tac /tmp/rollback-pairs.tsv)')&&rollbackBody.includes('psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f "$draft"')
  &&rollbackBody.includes("delete from supabase_migrations.schema_migrations where version = '$version';")
  &&rollbackBody.includes("if grep -v -E $'^[<>] (column|constraint)\\tfoundation_compute_reservations\\t' rollback-fingerprints/rolled-back.diff; then")
  &&rollbackFourRows>0&&rollbackFinalReset>rollbackFourRows&&!rollbackBody.includes('supabase migration up')&&rollbackBody.includes('set -euo pipefail')
  &&rollbackBody.split('catalog-fingerprints.sql').length===3&&!/catalog-fingerprints\.sql(?! \| LC_ALL=C sort > )/.test(rollbackBody)
  &&rollbackBody.includes('-f nextjs/scripts/db/catalog-fingerprints.sql | LC_ALL=C sort > rollback-fingerprints/boundary.tsv')
  &&rollbackBody.includes('-f nextjs/scripts/db/catalog-fingerprints.sql | LC_ALL=C sort > "rollback-fingerprints/$1.tsv"; }')
  &&!rollbackBody.includes('secrets.')&&!rollbackBody.includes('supabase db push')&&!rollbackBody.includes('--linked')&&!rollbackBody.includes('continue-on-error'),
  'the stage rollback rehearsal must run every draft newest-first under db-rehearsal\'s gate, admit only the four rows draft 4 keeps, and end on the released schema');
assert(dbRehearsal.includes("needs.collector-only-eligibility.outputs.affected != 'true' && needs.collector-only-eligibility.outputs.intended == 'false'"), 'unrelated transport must not run for an affected integration head');
assert(dbRehearsal.includes('Require an explicit collector classifier decision') && dbRehearsal.includes('path: collector-only-failure-receipt.json'), 'classifier protocol failures must retain an explicit failed/unqualified receipt');
assert(dbRehearsal.includes('receipt.pendingFullDebt') && dbRehearsal.includes("receipt.databaseObservation = 'not executed; inherited evidence unaccepted'") && dbRehearsal.includes('receipt.inheritedChecks = {}'), 'failed or missing classifier outputs must preserve release debt and reject inheritance');
assert(collectorVerifier.includes('REGRESSION_DEBT') && collectorVerifier.includes('37330362300') && collectorVerifier.includes('failed: 71'), 'latest observed 71-failure debt must remain explicit');
assert(knownRepair.includes("REPAIR_PARENT = '6a32dbbe2afeaa7d0c4c446becfe8994b913fcc1'") && knownRepair.includes('REPAIR_SOURCE_BLOBS = Object.freeze(') && knownRepair.includes('REPAIR_SEAL = Object.freeze('), 'targeted repair must bind the exact qualified parent, source preimages and sealed configuration');
for (const file of ['lib/copy-trust-guard.test.ts', 'lib/page-metadata.test.ts', 'lib/resources-hub.test.ts', 'lib/route-classification.test.ts']) assert(knownRepair.includes(`'${file}'`), 'targeted repair omitted an actual regression suite: ' + file);
assert(knownRepair.includes('EXPECTED_REPAIR_TESTS = 433') && knownRepair.includes('readKnownRepairExecution') && knownRepair.includes('resolveKnownRepairDebt'), '71-failure debt may clear only after the exact 17-suite report, separately from full qualification');
assert(repair.includes('node --test scripts/repair-known-regression.test.mjs') && repair.includes("--test-name-pattern='targeted regression transitive'"), 'targeted repair must execute the new source/evidence tests and actual transitive selection regression');
assert(repair.includes("if: always() && needs.plan.outputs.known_regression_repair == 'true'") && repair.includes('node scripts/repair-known-regression.mjs catalogue') && repair.includes('API_CATALOGUE_RESULT: ${{ needs.static.result }}') && repair.includes('TRANSITIVE_TEST_RESULT: ${{ needs.plan.result }}'), 'catalogue and transitive selector outcomes must be required without expensive fallback');
assert(repair.includes('TARGETED_REPAIR_UNIT_RESULT: ${{ needs.unit.result }}'), 'targeted repair must require the actual 17-suite outcome without a success fallback');
assert(collectorVerifier.includes('classifyKnownRepairIntent') && collectorVerifier.includes('verifyKnownRepairEligibility') && collectorVerifier.includes('repair.knownRepairPlan(normal, proof)'), 'both planning and independent DB classification must qualify the exact targeted source and evidence');
for (const workflow of [repair, dbRehearsal]) {
  assert(workflow.includes('actions: read') && workflow.includes('GH_TOKEN: ${{ github.token }}'), 'prior run evidence must use the read-only authenticated Actions API');
  assert(workflow.includes('fetch-depth: 0'), 'collector ancestry and complete source diff require full checkout history');
}
assert(repair.includes('node --test scripts/repair-collector-only.test.mjs') && repair.includes("--test-name-pattern='mounted|collector|report|browser project|browser groups|Playwright'"), 'collector-only must execute its selector/lineage and existing report/capture regressions');
assert(collectorVerifier.includes("'0d24a1c185cb05f931aa61413e8eb6da604c7113'") && collectorVerifier.includes("'9cc2d96094675468671602da60943ffa5eb5c1c4'") && collectorVerifier.includes("'c978599b44621801142cd81a5f3dfbb9802f27d0'"), 'collector-only must require all three immutable fix blobs');
assert(collectorVerifier.includes("'f082847ccd0eb5e65676f357d86a8025d143377b'") && collectorVerifier.includes('37320682454') && collectorVerifier.includes('111798647893') && collectorVerifier.includes('37320682223') && collectorVerifier.includes('111798647331'), 'collector-only must retain exact failed-Repair/successful-DB evidence lineage');
assert(repair.includes('PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}'), 'PR base must be retained separately');
assert(repair.includes('REPAIR_ANCHOR_SHA: 6401c3524b5294f3a395acede35e4632eb89c0fb'), 'authenticated full-pass repair anchor changed');
assert(planner.includes("export const AUDITED_REPAIR_ANCHOR_SHA = '6401c3524b5294f3a395acede35e4632eb89c0fb'"), 'selector anchor must match the authenticated full-pass SHA');
assert(planner.includes("runId: 37172599535"), 'successful 6401 database rehearsal must remain recorded as baseline evidence');
assert(planner.includes('latestMigrationReplayed: false'), 'baseline must not claim that the newest migration was replayed');
assert(planner.includes('baseline-pgtap-passed-latest-migration-not-replayed-37172599535'), 'database status must preserve the migration replay limitation');
assert(!planner.includes('migrationReapplyPassed: true'), 'latest migration replay cannot be reported as passed');
assert(planner.includes("selector: 'foundation-repair-anchor-6401-v2'"), 'selector policy version changed');
assert(planner.includes("GOOGLE_VIEWER_ACL_PREDECESSOR_SHA = '2ff7c521233064915123dfbccb7680716d39cc28'"), 'Google Viewer ACL scope must bind the exact PR #141 predecessor');
assert(planner.includes('GOOGLE_VIEWER_ACL_PREIMAGE_BLOBS = Object.freeze({') && planner.includes('GOOGLE_VIEWER_ACL_FINAL_BLOBS = Object.freeze({'), 'Google Viewer ACL selector must pin every exact preimage and candidate blob');
assert(planner.includes("GOOGLE_DRIVE_ACL_REFRESH_PREDECESSOR_SHA = '1e1d46ad428aa04081bef359d7dd8012d0d87834'") && planner.includes('GOOGLE_DRIVE_ACL_REFRESH_SOURCE_BLOBS = Object.freeze({'), 'ACL refresh evidence must bind the exact published predecessor and every source blob');
assert(planner.includes('verifyGoogleDriveAclRefreshScopeEvidence') && planner.includes('GOOGLE_DRIVE_ACL_REFRESH_FEATURE_PATHS') && planner.includes('google-drive-acl-refresh'), 'ACL refresh selection must remain an exact, fail-closed group');
assert(planner.includes('GOOGLE_DRIVE_ACL_REFRESH_ACL_OVERLAP_PATHS.has(path)') && planner.includes('googleDriveAclRefreshVerification?.eligible'), 'only qualified refresh evidence may authorize changed ACL boundary/capture blobs');
assert(planner.includes('GOOGLE_DRIVE_ACL_REFRESH_UNIT_TESTS') && planner.includes("'lib/acl-refresh-core.test.mjs'"), 'ACL refresh direct tests must be selected by the focused plan');
assert(planner.includes('GOOGLE_VIEWER_ACL_UNIT_TESTS = Object.freeze(['), 'Google Viewer ACL direct and helper test selection is missing');
assert(planner.includes('GOOGLE_VIEWER_ACL_WORKSPACE_OVERLAP_PATHS = new Set(['), 'ACL scope must account for the two exact workspace-progress overlaps');
assert(planner.includes('googleViewerAclVerification?.eligible') && planner.includes('WORKSPACE_SOURCE_ACL_VARIANT_BLOBS'), 'workspace overlap may accept ACL progress blobs only with exact ACL evidence');
assert(planner.includes('verifyGoogleViewerAclScopeEvidence') && planner.includes('googleViewerAclVerification?.eligible'), 'Google Viewer ACL scope must fail closed on missing or mismatched evidence');
assert(planner.includes('unregistered-draft-pending-disposable-pgtap') && planner.includes('supabase/drafts/google-viewer-principal-boundary.sql'), 'Google Viewer ACL SQL must remain an explicitly unregistered draft with database debt');
assert(planner.includes("'app/api/documents/[id]/progress/route.test.ts': '54e35fd493a56857cdf6393167017538e826aa2e'"), 'original workspace source proof must remain intact');
assert(planner.includes("'app/api/documents/[id]/progress/route.ts': 'c2ab73f10f2590eec7118fe85aa98bd6d023a305'"), 'original workspace route pin must remain intact');
assert(planner.includes("'app/api/documents/[id]/progress/route.test.ts': GOOGLE_VIEWER_ACL_FINAL_BLOBS['app/api/documents/[id]/progress/route.test.ts']"), 'workspace proof must accept the exact ACL-overlapped progress test blob');
assert(planner.includes("'app/api/documents/[id]/progress/route.ts': GOOGLE_VIEWER_ACL_FINAL_BLOBS['app/api/documents/[id]/progress/route.ts']"), 'workspace proof must accept the exact ACL-overlapped progress source blob');
assert(planner.includes("export const WORKSPACE_SOURCE_BROWSER_FILE = 'e2e/workspace-source-observation.spec.ts'"), 'workspace source browser path must remain exact');
assert(planner.includes('export const WORKSPACE_SOURCE_UNIT_FILES = Object.freeze(['), 'workspace source must expose its exact ten-unit selection');
assert(planner.includes("'lib/source-version-guard.test.ts'"), 'workspace source guard contract must remain selected');
assert(planner.includes('verifyWorkspaceSourceScopeEvidence'), 'workspace narrow scope must verify exact source blobs and path set');
assert(planner.includes('reviewedWorkspacePageBlobs') && planner.includes('reviewedWorkspaceBrowserBlob'), 'workspace exception must bind the reviewed page pair and E2E blob');
assert(planner.includes('globalConfigBase !== reviewedScopedConfigGlobalBlob') && planner.includes('globalConfigHead !== reviewedScopedConfigGlobalBlob'), 'workspace exception must fail closed if global Vitest config changes');
assert(runner.includes("args.push('--config', 'vitest.repair-scope.config.ts')"), 'out-of-default-include tests must use the repair-only Vitest config');
assert(runner.includes("args.push('--config', 'vitest.repair-scope.async.config.ts')") && runner.includes("'app/api/compile-jobs/route.test.ts'"), 'async compile-job route test must be runner-registered with its repair-only config');
assert(runner.includes("'app/api/documents/[id]/progress/route.test.ts'"), 'ACL progress-route unit path must remain supported by the repair runner');
assert(scopedVitest.includes('...inheritedIncludes') && scopedVitest.includes('components/compile-stage.test.tsx') && scopedVitest.includes('app/api/documents/**/route.test.ts'), 'repair-only config must inherit base settings and add only reviewed special test discovery');
assert(asyncScopedVitest.includes('...inheritedIncludes') && asyncScopedVitest.includes('components/compile-stage.test.tsx') && asyncScopedVitest.includes('app/api/documents/**/route.test.ts') && asyncScopedVitest.includes('app/api/compile-jobs/route.test.ts'), 'async repair config must inherit base settings and include only registered out-of-default routes');
assert(planner.includes('ASYNC_COMPILE_JOB_AUTHORITY_PATHS = Object.freeze([') && planner.includes('ASYNC_COMPILE_JOB_AUTHORITY_FINAL_BLOBS = Object.freeze({'), 'async authority scope must pin exact feature paths and final blobs');
assert(planner.includes("INTAKE_TRIAGE_PREDECESSOR_SHA = '8944cbfb0335f3120c71dc823b4106da5de4a6af'") && planner.includes('INTAKE_TRIAGE_SOURCE_BLOBS = Object.freeze({'), 'intake scope must pin the reviewed predecessor and exact source blobs');
assert(planner.includes('verifyIntakeTriageScopeEvidence') && planner.includes('intakeTriageVerification?.eligible'), 'intake scope must fail closed on candidate evidence mismatch');
assert(planner.includes('INTAKE_TRIAGE_UNIT_TESTS') && planner.includes('INTAKE_TRIAGE_BROWSER_FILE') && planner.includes("'lib/intake-triage-processing-quote.test.ts'") && planner.includes("'lib/intake-triage-paid-flow.test.ts'"), 'intake exact unit and browser selection must include the focused processing quote and paid flow regressions');
assert(globalVitest.includes('lib/**/*.test.ts'), 'focused intake lib tests must remain discoverable by the inherited Vitest config');
assert(planner.includes("INTAKE_TRIAGE_REPAIR_CONFIG_BLOB = '6ae26121a08e403d45a05387901ce59c41cc0f12'") && planner.includes('acceptedScopedConfigBlobs.push(INTAKE_TRIAGE_REPAIR_CONFIG_BLOB)'), 'intake evidence may authorize only the pinned repair-only Vitest config');
assert(planner.includes('googleViewerAclVerification?.eligible && intakeTriageVerification?.eligible') && planner.includes('...WORKSPACE_SOURCE_ACL_VARIANT_BLOBS'), 'workspace page, ACL routes and helper must compose only when both source proofs qualify');
assert(planner.includes('INTAKE_TRIAGE_TRIGGER_PATHS') && planner.includes('paths.some(path => INTAKE_TRIAGE_TRIGGER_PATHS.includes(path))'), 'intake scope must trigger only from distinctive triage feature paths');
assert(runner.includes('buildNodeTestArgs') && runner.includes('validateNodeTapReport') && runner.includes('--test-reporter=tap'), 'focused Node tests must run through the reviewed TAP-validated runner');
const aclBoundaryStage = dbRehearsal.indexOf('- name: Stage the reviewed ACL draft as a runner-local migration');
const aclRefreshStage = dbRehearsal.indexOf('- name: Stage the reviewed Google Drive ACL refresh after ACL boundary');
const refreshAsyncStage = dbRehearsal.indexOf('- name: Stage the reviewed async authority draft after ACL');
assert(aclBoundaryStage >= 0 && aclBoundaryStage < aclRefreshStage && aclRefreshStage < refreshAsyncStage, 'ACL refresh must be staged after the boundary and before the async successor');
const aclRefreshStep = dbRehearsal.slice(aclRefreshStage, refreshAsyncStage);
for (const digest of ['8aad3ffaf8d3062c764988029a1235db4e04ab181e0211524677f9f213e306bc', '04b75937e204db4da659352c6f9194c110018cd45715c72553ee0e2e41e8c4a8', 'ecc2b851051b7bbccaed09b231e44a9dcc4fabf6483f6b572fafe3488c1177e2']) {
  assert(aclRefreshStep.includes(digest), 'ACL refresh disposable staging checksum is missing: ' + digest);
}
assert(aclRefreshStep.includes('supabase/drafts/google-drive-acl-refresh/queue.sql') && aclRefreshStep.includes('supabase/drafts/google-drive-acl-refresh/tests/google_drive_acl_refresh_queue.sql') && aclRefreshStep.includes('sha256sum --check') && aclRefreshStep.includes('cmp --'), 'ACL refresh SQL and pgTAP must be exact-checked in the disposable chain');
assert(dbRehearsal.slice(refreshAsyncStage).includes('refresh_version') && dbRehearsal.slice(refreshAsyncStage).includes('order_version="$refresh_version"'), 'async migration must be ordered after the ephemeral ACL refresh migration when present');
assert(runner.includes('components/intake-triage-review.test.tsx') && runner.includes('components/intake-triage-review.interaction.test.ts'), 'repair runner must allow the exact intake component tests');
assert(scopedVitest.includes('components/intake-triage-review.test.tsx') && scopedVitest.includes('components/intake-triage-review.interaction.test.ts'), 'repair-only Vitest config must discover intake component tests');
assert(asyncScopedVitest.includes('components/intake-triage-review.test.tsx') && asyncScopedVitest.includes('components/intake-triage-review.interaction.test.ts'), 'async scoped Vitest config must preserve intake component discovery when scopes combine');
assert(planner.includes("'lib/compile-job-scheduling.test.ts'") && planner.includes("'lib/compile-job-migration.test.ts'") && planner.includes("'app/api/compile-jobs/route.test.ts'"), 'async authority scope must select scheduling, migration, and route regression tests');
assert(planner.includes("path.startsWith('supabase/') ? path : `nextjs/${path}`"), 'Supabase source and draft paths must resolve from repository root');
const aclStage = dbRehearsal.indexOf('- name: Stage the reviewed ACL draft as a runner-local migration');
const asyncStage = dbRehearsal.indexOf('- name: Stage the reviewed async authority draft after ACL');
assert(aclStage >= 0 && asyncStage > aclStage, 'async authority draft must stage after the ACL draft in the disposable database workflow');
assert(dbRehearsal.includes("supabase migration new compile_job_viewer_authority") && dbRehearsal.includes('[[ "$async_version" > "$order_version" ]]'), 'async draft staging must generate a unique strictly later migration version');
assert(dbRehearsal.includes('cp -- "$draft" "${generated[0]}"') && dbRehearsal.includes('cmp -- "$draft" "${generated[0]}"') && dbRehearsal.includes('sha256sum "$draft" "${generated[0]}"'), 'async migration staging must assert exact source copy and hashes');
assert(dbRehearsal.includes('supabase/drafts/compile-job-viewer-authority.sql') && !dbRehearsal.includes('supabase db push'), 'async SQL must stay a runner-local draft and never use remote push');
const intakeStage = dbRehearsal.indexOf('- name: Stage the reviewed intake triage draft after async authority');
const completedReadStage = dbRehearsal.indexOf('- name: Stage the exact completed-read producer draft after intake triage');
const completedReadChain = dbRehearsal.indexOf('- name: Read the head migration version out of the folder');
assert(completedReadStage > intakeStage && completedReadStage < completedReadChain, 'completed-read create-once draft must stage after intake and before the disposable chain reset');
const completedReadStep = dbRehearsal.slice(completedReadStage, completedReadChain);
for (const value of [
  'supabase/drafts/migrations/20261005130000_foundation_completed_read_proof.sql', 'supabase/drafts/tests/foundation_completed_read_proof.sql',
  'c92a5656175ebac658af6e1246160bff462edac34dfa6534a304797f572c8163', '3ef70e5c2d24aebaf67b06f89f86564e5b94d7154e8074dd2f8947693c129da1',
  'test "$intake_state" = ephemeral', 'test "${#existing[@]}" -eq 0', '[[ "$completed_read_version" > "$intake_version" ]]',
  '"$expected_migration_sha256" "$draft" "$expected_migration_sha256" "${generated[0]}"',
  '"$expected_test_sha256" "$test_source" "$expected_test_sha256" "$test_target"',
]) assert(completedReadStep.includes(value), 'completed-read staging is missing exact ordered/checksummed prerequisite: ' + value);
const completedReadReplay = dbRehearsal.slice(dbRehearsal.indexOf('- name: Apply the repair migrations a second time'), dbRehearsal.indexOf('- name: Race model-provider settlement'));
assert(!completedReadReplay.includes('completed_read_proof') && !completedReadReplay.includes('20261005') && !completedReadReplay.includes('2026*'), 'create-once completed-read draft must not enter the replay-safe loop');
assert((nativeDbBody.match(/supabase test db\n/g) ?? []).length === 2 && (affectedDbBody.match(/supabase test db\n/g) ?? []).length === 1, 'normal disposable replay retains both pgTAP executions and affected SQL runs one selected-fixture pass');
for (const result of ['steps.completed-read-draft.outcome', 'steps.pgtap-first.outcome', 'steps.pgtap-second.outcome']) assert(dbRehearsal.includes(result), 'completed-read final gate must require actual step outcome: ' + result);
assert(dbRehearsal.includes("if: always() && steps.completed-read-draft.outputs.state != 'absent'") && dbRehearsal.includes('run: node nextjs/scripts/repair-scope-gate.mjs database-draft'), 'completed-read rehearsal must fail closed on missing or skipped staging/pgTAP');
assert(planner.includes("COMPLETED_READ_PRODUCER_PREDECESSOR_SHA = '3a5be63e0901f9f1972f6793cac7891bf064af9e'") && planner.includes('COMPLETED_READ_PRODUCER_BLOBS = Object.freeze(') && planner.includes('verifyCompletedReadProducerScopeEvidence'), 'producer must bind all fifteen exact draft source files');
assert(planner.includes('completedReadProducerVerification?.eligible && Object.hasOwn(COMPLETED_READ_PRODUCER_BLOBS, path)'), 'OCR safety overrides may require only complete producer evidence');
for (const path of ['lib/api-error-codes.test.ts', 'lib/settle-route.test.ts', 'lib/completed-read-proof.test.ts']) assert(planner.includes(`'${path}'`), 'producer must select genuine Vitest tests: ' + path);
assert(globalVitest.includes('lib/**/*.test.ts') && runner.includes("const nodeUnitTestPaths = new Set(['lib/acl-refresh-core.test.mjs', 'lib/collection-compile-source-observations.test.mjs', 'lib/repair-node-evidence.test.mjs', 'public/developer/channel-install.test.mjs', 'scripts/db/agent-grant-race.test.mjs', 'scripts/db/agent-u37-db.test.mjs', 'scripts/db/connector-acl-race.test.mjs', 'scripts/db/database-restore-drill.test.mjs', 'scripts/db/job-lease-race.test.mjs', 'scripts/db/local-cluster.test.mjs', 'scripts/db/member-scope-race.test.mjs', 'scripts/db/migration-redefinition-guard.test.mjs', 'scripts/db/plan-allowance-race.test.mjs', 'scripts/db/run-sql-tests.test.mjs', 'scripts/db/world-transition-race.test.mjs'])"), 'catalogue full-corpus scans, settle route and helper must remain on Vitest discovery, never Node placeholders');
assert((repair.match(/npm ci --ignore-scripts --no-audit --no-fund/g) ?? []).length === 1 && repair.includes('CDR_WORKER_RESULT: ${{ needs.static.result }}'), 'producer must reuse one normal worker install/test/types step and its strict actual-outcome gate');
assert(intakeStage > asyncStage, 'intake triage draft must stage only after ACL and async authority');
assert(dbRehearsal.includes('supabase/drafts/migrations/20261004120000_foundation_intake_triage_v3.sql') && dbRehearsal.includes('supabase/drafts/tests/foundation_intake_triage_binding.sql'), 'intake rehearsal must source only the two reviewed drafts');
assert(dbRehearsal.includes('[[ "$intake_version" > "$async_version" ]]') && dbRehearsal.includes('existing=(supabase/migrations/*_foundation_intake_triage_v3.sql)'), 'intake migration staging must use a unique strictly later temporary version');
assert(dbRehearsal.includes('cmp --') && dbRehearsal.includes('expected_migration_sha256=') && dbRehearsal.includes('expected_test_sha256='), 'intake SQL and pgTAP copy must be exact hash-verified runner-local staging');
assert(dbRehearsal.includes('"$expected_migration_sha256" "$draft" "$expected_migration_sha256" "${generated[0]}"') && dbRehearsal.includes('"$expected_test_sha256" "$test_source" "$expected_test_sha256" "$test_target"'), 'both intake sha256sum checks must repeat the expected digest for the second file');
assert(dbRehearsal.indexOf('if [[ "$async_version" > "$now_version" ]]') < dbRehearsal.indexOf('while [[ ! "$now_version" > "$async_version" ]]'), 'intake staging must fail fast when the async version is in the future');
assert(dbRehearsal.includes('supabase/tests/foundation_intake_triage_binding.sql') && !dbRehearsal.includes('supabase db push'), 'intake pgTAP must run only in the disposable local database workflow');
assert(['components/compile-stage.test.tsx', 'components/intake-triage-review.test.tsx', 'components/intake-triage-review.interaction.test.ts', 'app/api/documents/**/route.test.ts', 'app/api/compile-jobs/route.test.ts'].every(include => globalVitest.includes(`"${include}"`)) && !globalVitest.includes('workspace-source-observation'), 'global Vitest config must discover the five PR suites (pnpm test and the prebuild hermetic run) and no browser spec');
assert(planner.includes("browser: String(plan.runDetailIntegrity || plan.browserFiles.length > 0)"), 'no-browser plans must skip browser install/build');
assert(repairFixture.repairAnchorSha === '6401c3524b5294f3a395acede35e4632eb89c0fb', 'repair path fixture must use the authenticated full-pass anchor');
assert(repairFixture.reviewedFilmScope.unitTestPath === 'nextjs/lib/film-motion-control.test.ts', 'film motion control test mapping changed');
assert(repairFixture.reviewedFilmScope.browserTestPath === 'nextjs/e2e/landing-hero-mobile.spec.ts', 'film mobile browser mapping changed');
assert(repairFixture.reviewedLandingFilmContinuity.sourcePaths.join(',') === 'nextjs/app/landing-v2.css,nextjs/components/landing-v2/landing-page.tsx,nextjs/components/landing-v2/hero-film.tsx', 'landing film continuity scope must remain exact');
assert(repairFixture.reviewedLandingFilmContinuity.browserProjects.join(',') === '360,390', 'landing film E2E must run on phone projects');
assert(repairFixture.reviewedLandingFilmDisclosure.browserProjects.join(',') === '390', 'film loading E2E must use only the project its test executes');
assert(repairFixture.pairedPublicUiCaptureCandidate.paths.length === 12, 'paired screenshot candidate path set must remain exact');
assert(repairFixture.pairedPublicUiCaptureCandidate.requiredScreenshotCount === 6, 'paired UI capture requires exactly six images');
for (const sourcePath of repairFixture.reviewedLandingFilmContinuity.sourcePaths) {
  assert(planner.includes(`path === '${sourcePath.replace(/^nextjs\//, '')}'`), `missing exact landing film mapping: ${sourcePath}`);
}
assert(planner.includes("['merge-base', '--is-ancestor', repairAnchorSha, headSha]"), 'anchor ancestry must be checked first');
assert(planner.includes("['diff', '--name-only', '-z', `${repairAnchorSha}..${headSha}`]"), 'tree diff must use the audited anchor and NUL filenames');
assert(planner.includes('PR_BASE_SHA'), 'CLI must receive the PR base independently');
// Repair scope is split into plan -> static / unit / browser (four shards) -> gate, and these pins hold it to the strength of the ci.yml and launch-qa job pins:
// the exact job set and order, each job's needs, timeout and skip condition, the gate's required-check identity, and the exact source of every result the gate reads.
const repairJobsText = repair.slice(repair.indexOf('\njobs:\n') + 1);
const repairJobIds = [...repairJobsText.matchAll(/^  ([a-z][a-z0-9-]*):$/gm)].map(match => match[1]);
const repairJob = id => {
  const at = repairJobsText.indexOf(`\n  ${id}:\n`);
  assert(at >= 0, `Repair workflow job is missing: ${id}`);
  const rest = repairJobsText.slice(at + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
};
assert(JSON.stringify(repairJobIds) === JSON.stringify(['plan', 'static', 'unit', 'browser', 'repair-scope']), 'repair jobs must be exactly plan, static, unit, browser and the repair-scope gate, in that order');
const [repairPlanJob, repairStaticJob, repairUnitJob, repairBrowserJob, repairGateJob] = repairJobIds.map(repairJob);
assert(repairGateJob.includes('    name: Repair scope validation\n') && repairGateJob.includes('    needs: [plan, static, unit, browser]\n') && repairGateJob.includes('\n    if: always()\n') && repairGateJob.includes('\n    timeout-minutes: 10\n'), 'the gate keeps the required check name and id, needs every job and always runs');
assert(!/\n    needs:/.test(repairPlanJob) && repairPlanJob.includes('\n    timeout-minutes: 10\n'), 'plan is the root job and times out at 10 minutes');
for (const [job, minutes] of [[repairStaticJob, 15], [repairUnitJob, 30], [repairBrowserJob, 30]]) assert(job.includes('    needs: plan\n') && job.includes(`    timeout-minutes: ${minutes}\n`), `static, unit and browser need plan alone and time out at 15, 30 and 30 minutes (${minutes})`);
assert(!/\n    if:/.test(repairStaticJob) && repairUnitJob.includes("    if: needs.plan.outputs.broader == 'true' || needs.plan.outputs.unit == 'true'\n") && repairBrowserJob.includes("    if: needs.plan.outputs.browser == 'true'\n"), 'static always runs; unit and browser are skipped from the plan outputs, never inside a step');
assert(repairBrowserJob.includes('      fail-fast: false\n') && repairBrowserJob.includes('        shard: [1, 2, 3, 4]\n') && repairBrowserJob.includes('    name: Repair scope browser shard ${{ matrix.shard }}/4\n'), 'browser is a four-shard matrix that never cancels a sibling shard');
// Job-level result sources: the gate consumes needs.*.result with no fallback; only its own capture steps are consumed as step outcomes.
const gateEnvStart = repairGateJob.indexOf('        env:\n', repairGateJob.indexOf('- name: Fail closed on missing or failed scoped checks'));
const gateEnvBlock = repairGateJob.slice(gateEnvStart, repairGateJob.indexOf('        run: node scripts/repair-scope-gate.mjs', gateEnvStart));
const gateEnv = Object.fromEntries([...gateEnvBlock.matchAll(/^          ([A-Z_]+): (.+)$/gm)].map(match => [match[1], match[2]]));
assert(JSON.stringify(gateEnv) === JSON.stringify({
  PLAN_RESULT: '${{ needs.plan.result }}', API_CATALOGUE_RESULT: '${{ needs.static.result }}', TARGETED_REPAIR_UNIT_RESULT: '${{ needs.unit.result }}',
  TRANSITIVE_TEST_RESULT: '${{ needs.plan.result }}', GH_TOKEN: '${{ github.token }}', SECRET_RESULT: '${{ needs.static.result }}', CHECK_RESULT: '${{ needs.static.result }}',
  VITEST_RESULT: '${{ needs.unit.result }}', AUX_RESULT: '${{ needs.unit.result }}', WORKFLOW_RESULT: '${{ needs.plan.result }}', CDR_WORKER_RESULT: '${{ needs.static.result }}',
  WORKSPACE_INTAKE_CAPTURE_RESULT: '${{ steps.workspace-intake-captures.outcome }}', PUBLIC_UI_CAPTURE_RESULT: '${{ steps.public-ui-screenshots.outcome }}',
  PUBLIC_PRODUCT_CAPTURE_RESULT: '${{ steps.public-product-captures.outcome }}', SOLUTIONS_CAPTURE_RESULT: '${{ steps.solutions-captures.outcome }}',
  HOME_PRICING_CAPTURE_RESULT: '${{ steps.home-pricing-captures.outcome }}', SELECTOR_TEST_RESULT: '${{ needs.plan.result }}', BROWSER_BUILD_RESULT: '${{ needs.browser.result }}',
  BROWSER_INSTALL_RESULT: '${{ needs.browser.result }}', BROWSER_RESULT: '${{ needs.browser.result }}', HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
}), 'the gate must read each result from its owning job (plan 4, static 4, unit 3, browser 3) and each capture from its own step, in a fixed set');
assert(!gateEnvBlock.includes('||') && !gateEnvBlock.includes("'success'") && !/\bsuccess\b/.test(gateEnvBlock.replace(/needs\.[a-z]+\.result/g, '')), 'no result fallback: a skipped or failed job is never folded into success in YAML');
assert(!/steps\.plan\./.test(repairStaticJob + repairUnitJob + repairBrowserJob + repairGateJob), 'only the plan job reads plan step outputs; every other job reads needs.plan.outputs');
assert((repair.match(/continue-on-error: true/g) ?? []).length === 2 && (repairGateJob.match(/continue-on-error: true/g) ?? []).length === 2 && !repairPlanJob.includes('continue-on-error') && !repairStaticJob.includes('continue-on-error') && !repairUnitJob.includes('continue-on-error') && !repairBrowserJob.includes('continue-on-error'), 'no job tolerates a failed step; only the gate\'s two optional artifact downloads may fail');
// plan job: dependency-free planning, contracts and selector regressions, in the old straight-line order, then the plan artifact.
{
  const order = ['- name: Plan changes since the authenticated full-pass anchor', '- name: Verify workflow and selector contracts', '- name: Run selector regression tests', '- name: Run browser report and screenshot regressions', '- name: Upload the exact-head plan'].map(name => repairPlanJob.indexOf(name));
  assert(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), 'plan job order: plan, workflow contracts, selector regressions, browser report regressions, plan artifact');
  assert(!repairPlanJob.includes('pnpm install') && !repairPlanJob.includes('pnpm/action-setup') && repairPlanJob.includes('fetch-depth: 0'), 'planning, workflow verification, selector and browser-report regressions precede and never need dependency installation');
  assert(repairPlanJob.includes('name: repair-plan-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}') && repairPlanJob.includes('path: nextjs/repair-plan.json') && /- name: Upload the exact-head plan\n        if: always\(\)\n/.test(repairPlanJob), 'the plan is uploaded under an exact-head name even when planning failed');
  for (const output of ['broader', 'unit', 'cdr_worker', 'browser', 'shardable', 'affected', 'known_regression_repair', 'workspace_intake_capture', 'public_ui_capture', 'home_pricing_capture', 'public_product_capture', 'solutions_capture']) assert(repairPlanJob.includes(`      ${output}: \${{ steps.plan.outputs.${output} }}\n`), `plan job must expose ${output}`);
}
// static job: one install, then held-pairs reader, secrets, types/lint, CDR worker, catalogue.
{
  // Planning artifacts: the catalogue reader and the unit runner read repair-plan.json, so both jobs restore the exact-head plan before using it.
  for (const job of [repairStaticJob, repairUnitJob]) assert(job.indexOf('name: repair-plan-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}') > job.indexOf('uses: actions/download-artifact@v4') && job.indexOf('uses: actions/download-artifact@v4') >= 0 && job.indexOf('uses: actions/download-artifact@v4') < job.indexOf('pnpm install --frozen-lockfile') && job.includes('          path: nextjs\n'), 'static and unit restore the exact-head plan before installing or running anything');
  const order = ['- run: pnpm install --frozen-lockfile', '- name: Run the held-pairs reader tests with dependencies installed', '- name: Scan repository secrets', '- name: Run TypeScript and lint checks', '- name: Run the normal CDR worker unit suite and types for reviewed OCR safety', '- name: Run the exact repair API catalogue readers separately'].map(name => repairStaticJob.indexOf(name));
  assert(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])) && repairStaticJob.includes("REPAIR_HELD_READER_REQUIRED: '1'") && repairStaticJob.includes("run: node --test --test-name-pattern='^affected held pairs' scripts/repair-scope.test.mjs"), 'the held-pairs reader tests must run right after dependency installation with the parser required');
  assert(/- name: Run TypeScript and lint checks\n        id: check\n        if: always\(\)\n/.test(repairStaticJob) && /id: cdr-worker\n        if: needs\.plan\.outputs\.cdr_worker == 'true' && steps\.secrets\.outcome == 'success' && steps\.check\.outcome == 'success'\n/.test(repairStaticJob), 'types/lint still run after a secret-scan failure; the worker suite runs only after both pass');
}
// unit job: targeted or full Vitest, full scripts, then the validated reports the gate re-reads.
{
  assert(repairUnitJob.includes("if: needs.plan.outputs.broader != 'true' && needs.plan.outputs.unit == 'true'\n        run: node scripts/run-repair-check.mjs unit") && repairUnitJob.includes("if: needs.plan.outputs.broader == 'true'\n        run: node scripts/run-hermetic-vitest.mjs") && repairUnitJob.includes("if: always() && needs.plan.outputs.broader == 'true'\n        run: pnpm test:scripts"), 'unit job runs targeted xor hermetic Vitest, and the script suite regardless of a Vitest failure');
  assert(repairUnitJob.includes('name: repair-unit-reports-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}') && repairUnitJob.includes('path: nextjs/node_modules/.cache/repair-scope-reports/') && repairUnitJob.includes('include-hidden-files: true') && /- name: Upload the unit reports\n        if: always\(\)\n/.test(repairUnitJob), 'unit reports are uploaded for the gate under an exact-head name');
}
// browser job: per-shard install, Chromium and build behind the shard plan, caches that never gate, and a manifest uploaded for every outcome.
{
  const order = ['- run: pnpm install --frozen-lockfile', '- name: Decide whether this shard has browser work', '- name: Cache the Playwright browsers', '- name: Install Chromium for detail-integrity coverage', '- name: Cache the Next build cache', '- name: Build the isolated live-commerce test bundle', "- name: Run this shard's selected browser checks against one production server", '- name: Upload the shard manifest and reports'].map(name => repairBrowserJob.indexOf(name));
  assert(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), 'browser job order: install, shard plan, caches, Chromium, build, browser run, manifest upload');
  assert(repairBrowserJob.includes("      - run: pnpm install --frozen-lockfile\n        if: needs.plan.outputs.shardable == 'true' || matrix.shard == 1\n") && repairBrowserJob.includes("id: shard\n        if: needs.plan.outputs.shardable == 'true' || matrix.shard == 1\n        run: node scripts/run-repair-check.mjs shard-plan --shard ${{ matrix.shard }}/4"), 'unsharded plans install and run in shard 1 only; shards 2-4 skip everything before the no-op manifest');
  for (const name of ['Install Chromium for detail-integrity coverage', 'Build the isolated live-commerce test bundle', 'Cache the Playwright browsers', 'Cache the Next build cache']) assert(conditionForStepIn(repairBrowserJob, name) === "steps.shard.outputs.active == 'true'", `browser job: ${name} runs only for an active shard`);
  assert(repairBrowserJob.includes("id: browser\n        if: steps.shard.outputs.active != 'true' || steps.browser-build.outcome == 'success'\n") && repairBrowserJob.includes('run: node scripts/run-repair-check.mjs browser --shard ${{ matrix.shard }}/4\n'), 'every shard runs the runner (it writes the manifest for ran, empty and no-op shards); a built shard runs only after a successful build');
  assert(repairBrowserJob.includes('path: ~/.cache/ms-playwright\n') && repairBrowserJob.includes("key: playwright-${{ runner.os }}-${{ hashFiles('nextjs/pnpm-lock.yaml') }}\n") && repairBrowserJob.includes('path: nextjs/.next/cache\n') && repairBrowserJob.includes("key: next-build-${{ runner.os }}-${{ hashFiles('nextjs/pnpm-lock.yaml') }}-${{ hashFiles('.github/workflows/repair-scope.yml') }}-${{ github.event.pull_request.head.sha }}\n") && repairBrowserJob.includes("restore-keys: |\n            next-build-${{ runner.os }}-${{ hashFiles('nextjs/pnpm-lock.yaml') }}-\n"), 'caches are keyed on the lockfile (and the build env owner), never shared as .next artifacts');
  assert(!repairBrowserJob.includes('upload-artifact') || !/path:[^\n]*\.next\b(?!\/cache)/.test(repairBrowserJob), 'the .next build output is never shared between jobs');
  assert(repairBrowserJob.includes('name: repair-browser-reports-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}-shard${{ matrix.shard }}') && /- name: Upload the shard manifest and reports\n        if: always\(\)\n/.test(repairBrowserJob) && repairBrowserJob.includes('include-hidden-files: true'), 'every shard uploads its manifest and reports, whatever happened');
  assert(repairBrowserJob.includes("if: always() && matrix.shard == 1 && needs.plan.outputs.shardable != 'true'\n") && repairBrowserJob.includes('name: repair-browser-captures-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}') && repairBrowserJob.includes('!nextjs/test-results/**/*.zip') && repairBrowserJob.includes('!nextjs/test-results/**/*.webm'), 'unsharded capture output uploads from shard 1 only, without traces or videos');
  assert(repairBrowserJob.includes("if: always() && steps.browser.outcome == 'failure'") && repairBrowserJob.includes('name: intake-browser-failure-'), 'intake failure diagnostics stay with the browser run');
  assert(!/V34_SHOW_HELD/.test(repairBrowserJob) && (repairBrowserJob.match(/COMMERCIAL_MODE: live/g) ?? []).length === 2 && (repairBrowserJob.match(/PLAYWRIGHT_LOCAL_HTTP: "1"/g) ?? []).length === 2, 'the build and the browser run keep the live-commerce test environment');
}
// gate job: every artifact restored to its original path, held-pair dependencies only for affected plans, then the unchanged capture verification and gate.
{
  const order = ['- name: Download the exact-head plan', '- name: Download the unit reports', '- name: Download every browser shard manifest and report', '- name: Download the unsharded capture output', '- name: Install dependencies for the held-pair re-derivation', '- name: Require the four synthetic mounted intake preflight capture pairs', '- name: Fail closed on missing or failed scoped checks', '- name: Publish exact-head scope receipt'].map(name => repairGateJob.indexOf(name));
  assert(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), 'gate job order: downloads, dependencies, capture verification, gate, receipt');
  assert(repairGateJob.includes('pattern: repair-browser-reports-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}-shard*\n          merge-multiple: true\n          path: nextjs/node_modules/.cache/repair-scope-reports') && repairGateJob.includes('path: nextjs/node_modules/.cache/repair-scope-reports\n') && repairGateJob.includes('path: nextjs/test-results\n'), 'shard reports and manifests, unit reports and captures return to their original paths');
  assert(/- name: Download every browser shard manifest and report\n        if: always\(\) && needs.browser.result != 'skipped'\n        uses/.test(repairGateJob) && /- name: Install dependencies for the held-pair re-derivation\n        if: always\(\) && needs.plan.outputs.affected == 'true'\n        run: pnpm install --frozen-lockfile/.test(repairGateJob), 'a skipped browser job downloads nothing; only affected plans install in the gate');
  assert(/id: gate\n        if: always\(\)\n/.test(repairGateJob) && repairGateJob.includes('name: repair-scope-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}') && repairGateJob.includes('retention-days: 30') && repairGateJob.includes('path: nextjs/repair-receipt.json') && repairGateJob.includes('if-no-files-found: error'), 'the receipt artifact keeps its name, path and 30-day retention');
}
assert((repair.match(/pnpm install --frozen-lockfile/g) ?? []).length === 4 && [repairStaticJob, repairUnitJob, repairBrowserJob, repairGateJob].every(job => (job.match(/pnpm install --frozen-lockfile/g) ?? []).length === 1), 'each of static, unit, browser and the gate installs at most once');
assert(repair.includes("node scripts/run-repair-check.mjs browser --shard ${{ matrix.shard }}/4") && !/run-repair-check\.mjs browser(?! --shard)/.test(repair), 'every browser invocation names its shard');
assert(repair.includes('node --test scripts/repair-scope.test.mjs'), 'report path and output-directory regressions must run before dependency installation');
assert(repair.includes('node scripts/run-repair-check.mjs unit'), 'targeted Vitest must use the argv-safe runner');
assert(repair.includes("needs.plan.outputs.unit == 'true'"), 'empty affected-unit scope must skip targeted Vitest safely');
assert(runner.includes('export function planBrowserRuns(files, runDetailIntegrity, held = new Map())'), 'selected browser files need reviewed project routing');
// WO-CI-7 r9: an affected plan drops only the (file, project) pairs whose every case a switch it reads holds; the report rule stays.
assert(runner.includes('for (const project of projects.filter(project => !held.get(file)?.includes(project))) {')
  &&runner.includes('const held = plan.affectedIntegration ? heldBrowserProjects(files) : new Map();')
  &&runner.includes("plan.affectedIntegration ? heldBrowserProjects(plan.browserFiles, workspaceRoot) : new Map()")
  &&runner.includes('export function heldBrowserProjects(files, workspaceRoot = repoRoot)')&&(runner.match(/heldBrowserProjects\(/g)??[]).length===3
  &&runner.includes('evaluateSkip(ts, predicate, info, project, importedValue) === true')
  &&reportValidator.includes('if (filePassed === 0) throw new Error(`Selected Playwright file had no executed passing test: ${file}`);'),
  'held browser pairs are derived from the switches each spec reads, only in the affected plan, and the one-passing-test rule is unchanged');
assert(runner.includes('if (assignment.runs.length === 0) { ok = true; return; }'), 'empty browser plans and empty shards must not start a server');
assert(repair.includes('node scripts/run-repair-check.mjs browser'), 'browser selection must use the argv-safe runner');
assert(planner.includes('public_ui_capture: String(plan.requirePublicUiScreenshots)'), 'screenshot requirement must be scoped to the exact paired candidate');
assert(runner.includes("'e2e/landing-hero-film-loading.spec.ts', ['390']"), 'new phone loading spec project mapping changed');
assert(runner.includes("'e2e/site-nav.spec.ts', ['1440']"), 'site-nav screenshots must be captured once by the desktop project');
assert(repair.includes("find test-results/repair-scope-playwright-* -type f -name 'public-ui-*.png'"), 'public UI screenshot collection must stay within unique Playwright output directories from the nextjs working directory');
for (const screenshot of [
  'public-ui-desktop-1440x900-docs-mcp.png',
  'public-ui-desktop-1440x900-home.png',
  'public-ui-desktop-1440x900-pricing.png',
  'public-ui-mobile-390x844-docs-mcp.png',
  'public-ui-mobile-390x844-home.png',
  'public-ui-mobile-390x844-pricing.png',
]) assert(repair.includes(screenshot), `public UI screenshot allowlist is missing ${screenshot}`);
assert(repair.includes('screenshots[@]} != ${#expected[@]}'), 'public UI screenshot artifact must require exactly six images');
assert(repair.includes("needs.plan.outputs.public_ui_capture == 'true'"), 'only the exact paired candidate may require screenshots');
assert(repair.includes('path: nextjs/test-results/**/public-ui-*.png'), 'public UI artifact must upload only the bounded screenshot path');
assert(repair.includes('retention-days: 3'), 'public UI screenshots must expire after three days');
assert(!repair.includes('${{ steps.plan.outputs.unit_files }}'), 'dynamic Vitest filenames must not enter a shell');
assert(!repair.includes('${{ steps.plan.outputs.browser_files }}'), 'dynamic browser filenames must not enter a shell');
assert(runner.includes('shell: false'), 'selected paths must be passed as process arguments');
assert(runner.includes("'--reporter=json'"), 'selected unit and browser runs must write machine-readable JSON reports');
assert(runner.includes("args.push('--output', outputDir)"), 'each Playwright invocation must use its own screenshot output directory');
assert(runner.includes("resolve(workspaceRoot, 'test-results', `repair-scope-playwright-${index + 1}`)"), 'Playwright output directories must remain uniquely numbered under test-results');
assert(runner.includes('readAndValidateVitestReport') && runner.includes('readAndValidatePlaywrightReport'), 'test success must be checked against per-file JSON results');
assert(reportValidator.includes('no executed passing test'), 'reports with skipped-only selected files must fail');
assert(reportValidator.includes('actual === selected') && reportValidator.includes('relative(root, absolute)'), 'JSON report paths must resolve to exact files beneath the workspace root');
const playwrightMatcherStart = reportValidator.indexOf('function playwrightReportContainsPath');
const playwrightMatcherEnd = reportValidator.indexOf('\n}', playwrightMatcherStart);
assert(playwrightMatcherStart >= 0 && playwrightMatcherEnd > playwrightMatcherStart, 'Playwright report matcher is missing');
assert(!reportValidator.slice(playwrightMatcherStart, playwrightMatcherEnd).includes('endsWith('), 'Playwright report matching must not accept suffix-only path identity');
assert(reportValidator.includes('report.config?.rootDir') && reportValidator.includes('resolveWorkspaceRoot(reportRootDir, workspaceRoot)'), 'relative Playwright report paths must resolve against validated JSON config.rootDir metadata');
assert(runner.includes('realpathSync(resolved)'), 'selected paths must be checked after symlink resolution');
assert(runner.includes("delete env.PADDLE_SANDBOX"), 'live browser runner must clear sandbox mode');
assert(runner.includes("delete env.VERCEL_ENV"), 'live browser runner must clear deployment mode');
assert(runner.includes("file !== 'e2e/detail-integrity.spec.ts'"), 'detail-integrity must not be repeated in audit');
assert(!repair.includes('skip-ci') && !repair.includes('skipdrafttests'), 'skip marker is forbidden');

assert(knownRepair.includes("INTAKE_PARENT = '8956734a6675ae79d5081e77f551e0cb49cf8a39'") && knownRepair.includes('INTAKE_SOURCE_BLOBS = Object.freeze(') && knownRepair.includes('INTAKE_PARENT_BLOBS = Object.freeze('), 'presentation admission must pin the nine exact sources over qualified 895');
assert(collectorVerifier.includes('classifyIntakePresentationIntent') && collectorVerifier.includes('verifyIntakePresentationEligibility') && collectorVerifier.includes('repair.intakePresentationPlan(normal, proof)'), 'Repair and DB classifier must share exact intake source and authenticated receipt proof');
assert(knownRepair.includes('readIntakeParentReceipt') && knownRepair.includes('87ce07d11e5bfca7b2629e81a3737bf722999dd2f7709286bce8b1926d6c0281') && knownRepair.includes('resolution.passed !== 433') && knownRepair.includes('resolution.catalogue.passed !== 13'), '895 resolution requires authenticated archive bytes and actual historical counts');
assert(repair.includes("steps.plan.outputs.intake_presentation") && knownRepair.includes('validateIntakeBrowserReport') && knownRepair.includes('readIntakePresentationExecution'), 'presentation must execute all source/report contracts and require actual selected reports');
assert(knownRepair.includes("'components/intake-triage-review.test.tsx'") && knownRepair.includes("'lib/copy-trust-guard.test.ts'") && knownRepair.includes("project: 'audit'") && knownRepair.includes("project: '1440'"), 'presentation tests must remain in their owning configured projects');
assert(knownRepair.includes('COORDINATED_UI_SOURCE_BLOBS = Object.freeze(') && knownRepair.includes('COORDINATED_UI_PARENT_BLOBS = Object.freeze(') && knownRepair.includes('intakeSourceProfile(profile.parent, true)'), 'combined UI admission must bind exact sources and owning unchanged files over the frozen parent');
assert(runner.includes("'components/landing-v2/hero-source-card.test.tsx'") && scopedVitest.includes('components/landing-v2/hero-source-card.test.tsx'), 'hero component owner requires registered argv path and repair-only Vitest discovery');
assert(runner.includes("['e2e/pricing-plan-overview.spec.ts', ['1440', '390']]") && runner.includes('planned.projects ?? [planned.project]'), 'pricing requires explicit projects and every configured browser group must validate project outcomes');
assert(knownRepair.includes('selection.unitFiles') && knownRepair.includes('planBrowserRuns(selection.browserFiles') && knownRepair.includes('intakeResults') && knownRepair.includes('intakeUnits') && knownRepair.includes('matches.length!==1'), 'aggregate reports must validate the whole selected run before strict intake subsets');
assert(planner.includes('public_ui_capture: String(plan.requirePublicUiScreenshots)') && collectorVerifier.includes('home_pricing_capture: Boolean(plan.requireHomePricingCaptures)'), 'capture outputs must follow authenticated plan requirements');
assert(repair.includes('PUBLIC_UI_CAPTURE_RESULT:') && repair.includes('HOME_PRICING_CAPTURE_RESULT:') && repair.includes('node scripts/run-repair-check.mjs home-pricing-captures'), 'final gate must require both public screenshot and exact new capture outcomes');
const publicCaptureStart=repair.indexOf('- name: Upload only the ten named public Home and Pricing captures'), publicCaptureEnd=repair.indexOf('- name: Fail closed',publicCaptureStart),publicCaptures=repair.slice(publicCaptureStart,publicCaptureEnd);
assert(publicCaptureStart>=0 && publicCaptures.includes('if-no-files-found: error') && publicCaptures.includes('retention-days: 3') && !publicCaptures.includes('**') && !publicCaptures.includes('trace'), 'new capture upload must use exact names, error on missing files, bounded retention and no traces');
for(const name of ['home-source-phone-360','home-source-phone-390',...['1440','390'].flatMap(width=>['visible','dismissed'].map(state=>`home-first-screen-${width}-consent-${state}`)),...['en','ko'].flatMap(locale=>['390','1440'].map(width=>`pricing-overview-${locale}-${width}`))]) assert(publicCaptures.includes('/'+name+'.png'), 'missing exact public capture name: '+name);

// Native admission is a narrow extension of the same source/plan/receipt mechanism.
assert(collectorVerifier.includes("NATIVE_DB_PARENT = \"a3b11ed0de892552b968d032ec63d39493e8ff94\"")&&collectorVerifier.includes('verifyNativeDbSource')&&collectorVerifier.includes('nativeDbLineageFailures'), 'native source requires the exact qualified a3b parent and final lineage proof');
assert(collectorVerifier.includes('a9cf865578f6b88befd8d1e0e44960b3c0d59ba3b090b73a904082bfd5b23124')&&collectorVerifier.includes('NATIVE_DB_TRANSPORT_BLOBS')&&collectorVerifier.includes('tree(COLLECTOR_BASE,p)!==pin'), 'native parent archive and exact historical transport dependencies must be bound');
assert(repair.includes("steps.plan.outputs.native_database")&&repair.includes('node --test scripts/repair-collector-only.test.mjs scripts/repair-scope.test.mjs scripts/repair-known-regression.test.mjs'), 'native admission and shared-helper owner contracts must run in the actual configured selector step');
assert(dbRehearsal.includes('NATIVE_DATABASE_RESULT:')&&dbRehearsal.includes('nativeDbJobDecision')&&dbRehearsal.includes('native_database: ${{ steps.scope.outputs.native_database }}'), 'native DB protocol must emit and validate a distinct fresh-execution decision');
assert(dbRehearsal.includes("outputs.native_database == 'false'\n    runs-on: ubuntu-latest\n    timeout-minutes: 20"), 'native rehearsal must not rerun unchanged storage transport');
assert(nativeDbBody.includes('REQUIRE_NATIVE_DB_SCOPE: "1"')&&nativeDbBody.includes('Revalidate exact native scope before disposable database setup')&&nativeDbBody.includes('ref: ${{ github.event.pull_request.head.sha || github.sha }}'), 'native DB must revalidate and execute exact requested-head source before CLI setup');
assert(nativeDbBody.includes("env.NATIVE_SCOPE_REQUIRED === 'true' && env.NATIVE_CHECKOUT_HEAD !== env.NATIVE_REQUESTED_HEAD")&&nativeDbBody.includes('test "$NATIVE_SCOPE_REQUIRED" != true'), 'required native scope must reject absent staging and a different checkout');
assert(nativeDbBody.includes("if: always() && (needs.collector-only-eligibility.outputs.native_database == 'true' || steps.native-sql-drafts.outputs.state != 'absent')"), 'required native gate and failure receipt must run even for absent staging state');
assert(collectorVerifier.includes("deferredGroups:['database-contract']")&&collectorVerifier.includes("pendingQualificationDebt:['database-contract']")&&collectorVerifier.includes('databaseBaselineEvidence:undefined')&&collectorVerifier.includes('freshDatabaseRequired:true,databaseInherited:false'), 'native changed SQL must invalidate DB inheritance and preserve debt');
const nativeGateSource=readFileSync(resolve(repo,'nextjs/scripts/repair-scope-gate.mjs'),'utf8');
assert(nativeGateSource.includes('verifyNativeDbEligibility({headSha:env.HEAD_SHA})')&&nativeGateSource.includes('nativeDbLineageFailures(plan,proof)')&&nativeGateSource.includes('no DB inheritance accepted'), 'final Repair gate must revalidate native proof and cannot clear separate DB debt');
assert(collectorVerifier.includes('PUBLIC_PAGES_PARENT = Object.freeze("28d675b2ed3f8bf93ba439caca61940d477423e5")')&&collectorVerifier.includes('verifyPublicPagesSource')&&collectorVerifier.includes('verifyPublicPagesEvidence'), 'public product admission requires exact28d source and receipt identities');
assert(repair.includes("steps.plan.outputs.public_pages")&&repair.includes('PUBLIC_PRODUCT_CAPTURE_RESULT:')&&nativeGateSource.includes('publicPagesLineageFailures(plan,proof)')&&nativeGateSource.includes('readPublicProductExecution(process.cwd(),plan)'), 'public product scope and actual execution require final gate revalidation');
assert(runner.includes("['e2e/public-package-proof.spec.ts', ['1440']]")&&runner.includes("['e2e/compiler-contract.spec.ts', ['1440', '390', 'reduced-motion']]"), 'public product owners must run in their configured projects');
const productStart=repair.indexOf('- name: Upload only sixteen named public product captures'),productEnd=repair.indexOf('- name: Fail closed',productStart),product=repair.slice(productStart,productEnd);
assert(productStart>=0&&product.includes('if-no-files-found: error')&&product.includes('retention-days: 3')&&!product.includes('**')&&!product.includes('trace')&&(product.match(/nextjs\/test-results\/repair-scope-public-product\//g)??[]).length===16, 'public product artifact requires exactly16 named PNGs');
assert(collectorVerifier.includes("nativeReceipt.realConcurrency!=='UNRUN'")&&collectorVerifier.includes("nativeReceipt.canonicalPinnedRowCrossSessionFk!=='UNRUN'"), 'historical native SQL success cannot clear native concurrency or cross-session FK debt');
assert(collectorVerifier.includes("SOLUTIONS_PARENT='62362e39b4052458fc15f8731dbccf45d9b73f63'")&&collectorVerifier.includes('SOLUTIONS_PARENT_TREE')&&collectorVerifier.includes('SOLUTIONS_SOURCE_BLOBS')&&collectorVerifier.includes('SOLUTIONS_PARENT_CONFIG_BLOBS'), 'Solutions source admission must bind exact623 ancestry and every source/configuration leaf');
assert(collectorVerifier.includes("parent===SOLUTIONS_PARENT&&paths.some(p=>SOLUTIONS_CONFIG_PATHS.includes(p))")&&collectorVerifier.includes("Solutions candidate requires one exact parent.")&&collectorVerifier.includes("intent?.classification!=='intended'"), 'Solutions intent must cover every owned source and every exact623 configuration edit, single-parent only');
assert(nativeGateSource.includes('verifySolutionsEligibility({headSha:env.HEAD_SHA})')&&nativeGateSource.includes('solutionsPagesLineageFailures(plan,proof)')&&collectorVerifier.includes('readBoundSolutionsWorldReceipt')&&knownRepair.includes('declaredSizes.some(value => value !== SOLUTIONS_NATIVE_WORLD_ARTIFACT.bytes)'), 'Solutions reuses only source-bound623 SQL and exact inherited receipts');
for(const pin of ['PUBLIC_PAGES_DB_BLOBS','NATIVE_DB_TRANSPORT_BLOBS','NATIVE_WORLD_SOURCE_BLOBS','NATIVE_WORLD_PREREQUISITE_BLOBS'])assert(collectorVerifier.includes(`for(const[p,d]of Object.entries(${pin}))if(entry(SOLUTIONS_PARENT,p)!==`), 'Solutions SQL reuse must pin unchanged SQL, migration, wrapper and dependency input: '+pin);
assert(collectorVerifier.includes("wr.realConcurrency!=='UNRUN'")&&collectorVerifier.includes("wr.canonicalPinnedRowCrossSessionFk!=='UNRUN'")&&collectorVerifier.includes("wr.reservationExpiryCrossSession!=='UNRUN'")&&collectorVerifier.includes('runFullHermeticVitest:false')&&!collectorVerifier.includes('run-hermetic-vitest'), 'Solutions SQL reuse leaves cross-session evidence UNRUN and never selects or substitutes hermetic Vitest');
assert(collectorVerifier.includes('native-world-real-concurrency')&&collectorVerifier.includes('native-world-canonical-pinned-row-cross-session-fk')&&collectorVerifier.includes('native-world-reservation-expiry-cross-session'), 'Solutions must retain the native World execution debt');
assert(runner.includes("['e2e/solutions-workflows.spec.ts', ['1440']],")&&(runner.match(/\['e2e\/solutions-workflows\.spec\.ts', \[/g)??[]).length===1&&runner.includes('export const SOLUTIONS_BROWSER_TITLES')&&runner.includes('browser.passed!==6')&&runner.includes("runs[0].project!=='1440'")&&runner.includes('SOLUTIONS_CAPTURE_BINDINGS.length!==104'), 'Solutions must execute six cases once in1440 and bind exactly104 captures');
assert(runner.includes('SOLUTIONS_CAPTURE_SET_COUNTS=Object.freeze({viewport:18,proof:5,preview:6,cta:54,evidence:15,package:6})')&&runner.includes('[390,1440,1920].flatMap(width=>[')&&runner.includes("owner.title!==spec.title")&&runner.includes("b.kind!=='element'&&(width!==b.width||height!==b.height)"), 'Solutions captures require the exact 18/5/6/54/15/6 named set across 390/1440/1920, owned by their exact case');
const solutionsSelectorStep=repair.slice(repair.indexOf('- name: Run selector regression tests'),repair.indexOf('- name: Run browser report and screenshot regressions')),solutionsReportStep=repair.slice(repair.indexOf('- name: Run browser report and screenshot regressions'),repair.indexOf('\n  static:\n'));
assert(solutionsSelectorStep.includes("[ '${{ steps.plan.outputs.solutions_pages }}' = true ]; then\n            node --test scripts/repair-collector-only.test.mjs scripts/repair-scope.test.mjs scripts/repair-known-regression.test.mjs")&&solutionsReportStep.includes("elif [ '${{ steps.plan.outputs.solutions_pages }}' = true ]; then\n            node --test scripts/repair-scope.test.mjs\n"), 'Solutions must run every selector owner and the complete browser report contract suite');
const solutionsUploadStart=repair.indexOf('- name: Upload only named Solutions captures'),solutionsUpload=repair.slice(solutionsUploadStart,repair.indexOf('- name: Fail closed',solutionsUploadStart));
assert(repair.includes("if: always() && needs.plan.outputs.solutions_capture == 'true'\n        run: node scripts/run-repair-check.mjs solutions-captures")&&solutionsUploadStart>=0&&solutionsUpload.includes("if: always() && steps.solutions-captures.outcome == 'success'")&&solutionsUpload.includes('name: solutions-workflows-')&&solutionsUpload.includes('path: nextjs/test-results/repair-scope-solutions/\n')&&solutionsUpload.includes('if-no-files-found: error')&&solutionsUpload.includes('retention-days: 3')&&!solutionsUpload.includes('*')&&!solutionsUpload.includes('trace')&&repair.includes('SOLUTIONS_CAPTURE_RESULT: ${{ steps.solutions-captures.outcome }}'), 'Solutions browser and exact capture artifact must be separately gated and bounded');
assert(nativeGateSource.includes('readSolutionsWorkflowExecution')&&nativeGateSource.includes('solutionsPagesLineageFailures')&&nativeGateSource.includes('solutionsCaptureCollection'), 'final gate must revalidate exact-source Solutions reports and capture collection');

// Explore repair over exact424 is additive: its own classifier, source pins, report owner and gate branch; the workflow is untouched.
const exploreCli=collectorVerifier.slice(collectorVerifier.lastIndexOf('if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]))'));
assert(collectorVerifier.includes("EXPLORE_REPAIR_PARENT='424f5737752d723bcd81ad7d06b7d977880a1b02'")&&collectorVerifier.includes("EXPLORE_REPAIR_WORKFLOW_BLOB='0990f734a31660dd5a29164f5cb0068aaac91b6c'")&&exploreCli.includes('classifyExploreRepairIntent({headSha})')&&exploreCli.indexOf('classifyExploreRepairIntent({headSha})')<exploreCli.indexOf('classifySolutionsIntent({headSha})'), 'Explore repair must bind exact424 and the unchanged workflow blob, and route before the exact623 Solutions classifier');
for(const blob of ['5c247a99e23015994b83ac2e3fa388a6c00ed750','d149e38dc68bae082a52596740b14b0f071c17f6','7df199503c8014f7ccf5f13df689dacbb4c5265a','7e2720289a104e34b192ce66017aacafef06ccd0','961f4fdafd3e12bb790cebdd08560f607d40a64f'])assert(collectorVerifier.includes(`after:'${blob}'`), 'Explore repair is missing an exact final UI blob: '+blob);
assert(collectorVerifier.includes('Cumulative623 delta must be the eleven tree sources and nine Solutions configuration paths.')&&collectorVerifier.includes('for(const p of EXPLORE_REPAIR_UNCHANGED_SOLUTIONS_SOURCES)')&&collectorVerifier.includes("groups:['selector-config','explore-repair']")&&collectorVerifier.includes('historicalBrowserFailure:{...EXPLORE_REPAIR_FAILED_PARENT}')&&collectorVerifier.includes('solutions_pages:Boolean(plan.solutionsPagesPresentation||plan.exploreRepairPresentation)'), 'Explore repair must pin the eleven-source tree, reuse the Solutions lane and retain failed424 history');
assert(collectorVerifier.includes("const exploreCases=verifyExploreSpecSource(git(['show',`${headSha}:nextjs/e2e/explore.spec.ts`],'buffer'));")&&runner.includes('export const EXPLORE_DEEP_LINK_CONTRACT')&&runner.includes('export const EXPLORE_1440_ALLOWED_SKIPS'), 'Explore source admission must bind each case, its own skip predicate and the deep-link checks');
// Scoped to the exact shared browserProjectsByFile declaration (unique start/end, fail closed); the separate
// EXPLORE_REPAIR_BROWSER_FILES declaration is legitimate and is not part of the shared map. The ordinary affected
// explore-answer owner is admitted there only as one literal 1440 row; the historical 424 report keeps its own planner.
const lfRunner=runner.replace(/\r\n/g,'\n'),sharedMapStart=lfRunner.indexOf('\nconst browserProjectsByFile = new Map([\n'),sharedMapEnd=lfRunner.indexOf('\n]);',sharedMapStart+1),sharedMap=sharedMapStart<0||sharedMapEnd<0?'':lfRunner.slice(sharedMapStart,sharedMapEnd);
assert(!sharedBrowserProjectsMapExcludesExplore(runner)&&sharedMap&&lfRunner.indexOf('const browserProjectsByFile = new Map([',sharedMapStart+2)<0&&(sharedMap.match(/explore/gi)??[]).length===1&&(sharedMap.match(/\n  \['e2e\/explore\.spec\.ts', \['1440'\]\],/g)??[]).length===1
  &&lfRunner.includes("const registeredUnitTestPaths = new Set([\n  'app/api/documents/[id]/progress/route.test.ts',\n  'app/api/compile-jobs/route.test.ts',\n  'components/compile-stage.test.tsx',\n  'components/intake-triage-review.interaction.test.ts',\n  'components/intake-triage-review.test.tsx',\n  'components/landing-v2/hero-source-card.test.tsx',\n  'components/evaluation-page.test.tsx',\n  'components/explore/evidence-workbench.test.tsx',\n  'components/compile-stage-player.mobile-view.test.tsx',\n  'eval/ask-quality/metrics.test.ts',\n  // W2-E2 answerability replay: the one E2 eval suite its owner selects; also in the base include as eval/**/metrics.test.ts.\n  'eval/ask-quality/e2/metrics.test.ts',\n  // Gold QA eval harness: the one suite its owner selects; also in the base include as eval/**/metrics.test.ts.\n  'eval/gold-qa/metrics.test.ts',\n]);\nconst asyncRouteUnitTestPath")
  &&planner.includes("affectedGroup('explore-answer', /^nextjs\\/(?:lib\\/explore-(?:(?:sample|story)(?:\\.test)?|entry-proof\\.test)\\.ts|components\\/explore\\/(?:ask-overlay|evidence-act|evidence-workbench(?:\\.test)?|technical-details)\\.tsx|e2e\\/explore\\.spec\\.ts)$/,")
  &&planner.includes("{ unitFiles: ['lib/explore-entry-proof.test.ts', 'lib/explore-sample.test.ts', 'lib/explore-story.test.ts', 'lib/visual-world-model.test.ts', 'components/explore/evidence-workbench.test.tsx'], browserFiles: ['e2e/explore.spec.ts'] }),")&&(planner.match(/explore-answer/g)??[]).length===1
  &&runner.includes("const units = vitestFiles.length ? readAndValidateVitestReport(resolve(reportDir, 'vitest.json'), vitestFiles) : null;")&&runner.includes('return planBrowserRuns(plan.browserFiles, plan.runDetailIntegrity, plan.affectedIntegration ? heldBrowserProjects(plan.browserFiles, workspaceRoot) : new Map());')&&runner.includes('const browsers = plannedRuns.map((planned, index) => ({')
  &&runner.includes('export function planExploreRepairBrowserRuns(files,runDetailIntegrity)')&&runner.includes('plan.exploreRepairPresentation ? planExploreRepairBrowserRuns(files, plan.runDetailIntegrity) : planBrowserRuns(files, plan.runDetailIntegrity, held)'), 'Explore answer enters the shared map only as one exact 1440 row with its five ordinary suites, the exact eleven-path owner and the registered TSX suite, rereading its actual reports; the historical 424 Explore report2 stays separate');
// The pinned Set literal is the whole admission list only if nothing else touches it: the identifier appears exactly at its
// declaration, in validateSelectedPath and in buildUnitArgs, so a registeredUnitTestPaths.add(...) elsewhere is refused.
assert((lfRunner.match(/\bregisteredUnitTestPaths\b/g) ?? []).length === 3, 'run-repair-check.mjs names registeredUnitTestPaths exactly three times (declaration, validateSelectedPath, buildUnitArgs); any other use is refused');
assert(runner.includes('exploreBrowser.passed!==17||exploreBrowser.skipped!==2')&&runner.includes('ur.numTotalTests!==34')&&runner.includes('(results[0].attachments??[]).length')&&runner.includes("runs.length!==(explore?2:1)"), 'Explore report requires 17 passes, only the two bound skips and no attachment; Solutions units grow to 34 and capture ownership stays report1');
assert(nativeGateSource.includes('verifyExploreRepairEligibility({headSha:env.HEAD_SHA})')&&nativeGateSource.includes('exploreRepairLineageFailures(plan,proof)')&&nativeGateSource.includes('readExploreRepairExecution(process.cwd(),plan)')&&nativeGateSource.includes("fullQualification: 'pending'"), 'final gate must revalidate the Explore repair source and both actual reports while full qualification stays pending');
// The exact454 successor is additive: routed before424, pinned to actual454 ancestry/tree and the unchanged runner/workflow, with both failures kept as history.
assert(collectorVerifier.includes("EXPLORE_SUCCESSOR_PARENT='4540cd47cc881b5d2339c70159bc657047149204'")&&collectorVerifier.includes("EXPLORE_SUCCESSOR_PARENT_TREE='7cce3c9f266cf4715a02ebd7676c17b38a700a90'")&&collectorVerifier.includes("EXPLORE_SUCCESSOR_RUNNER_BLOB='6cede7a8b0cb529409f24f4bfcae0b111df4c1ed'")&&exploreCli.includes('classifyExploreSuccessorIntent({headSha})')&&exploreCli.indexOf('classifyExploreSuccessorIntent({headSha})')<exploreCli.indexOf('classifyExploreRepairIntent({headSha})'), 'Explore repair successor must bind exact454, its tree and the unchanged runner, and route before the exact424 classifier');
assert(collectorVerifier.includes('Explore repair successor must change exactly the five corrective selector/checker paths, with no other path.')&&collectorVerifier.includes('Cumulative623 successor delta must be the eleven tree sources and nine Solutions configuration paths.')&&collectorVerifier.includes("const selection=exploreRepairPlan(normal,{...proof,source:{...proof.source,profile:'explore-repair'}});"), 'Explore repair successor must keep the cumulative20-path tree and reuse the unchanged424 selection');
assert(collectorVerifier.includes('runId:37461081048,jobId:112260519816')&&collectorVerifier.includes("failedAt:'nextjs/scripts/verify-repair-workflows.mjs:307'")&&collectorVerifier.includes("dependencyInstall:'not executed',productTests:'not executed',browserTests:'not executed'")&&collectorVerifier.includes('historicalStaticFailure:{...EXPLORE_SUCCESSOR_FAILED_PARENT}')&&collectorVerifier.includes('historicalBrowserFailure:{...EXPLORE_REPAIR_FAILED_PARENT},historicalStaticFailure'), 'Explore repair successor keeps the failed424 browser and failed454 static history, and454 is never test evidence');
assert(collectorVerifier.includes('return verifyExploreSuccessorEligibility({headSha,exec,api,intent:successor});')&&collectorVerifier.includes('return exploreSuccessorLineageFailures(plan,proof);')&&collectorVerifier.includes('return authenticateFailedExploreSuccessorResolution(receipt,{intent:successorIntent,api:exploreApi});'), 'the unchanged gate and DB failure receipt reach the successor only through actual head re-derivation');
const playwrightConfig=readFileSync(resolve(repo,'nextjs/playwright.config.ts'),'utf8');
assert(playwrightConfig.includes('const widths = [1920, 1440, 1280, 1024, 768, 390, 360] as const;')&&playwrightConfig.includes('use: { viewport: { width, height: width <= 390 ? 844 : 900 } },')&&playwrightConfig.includes('name: "reduced-motion",'), 'Explore skip predicates assume project1440 is a 1440-wide width project distinct from reduced-motion');
assert(!/explore/i.test(repair), 'the Repair workflow gains no Explore step, capture, artifact, trace or upload');
// The exact2bb native World race profile is additive: its own first-routed classifier, exact additions and owner preimages, an inherited-only
// parent, an explicit DB disposition, the two focused contract suites in Repair and a dedicated hosted workflow that alone runs the seven cases.
const raceCli=collectorVerifier.slice(collectorVerifier.lastIndexOf('if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]))'));
assert(collectorVerifier.includes("NATIVE_RACE_PARENT='2bbcc5b10f400cfc554294e3467491405ab757e7'")&&collectorVerifier.includes("NATIVE_RACE_PARENT_TREE='b0ef9d53eb4f73270a5da12ecbb944c6b9c59230'")&&raceCli.includes('classifyNativeRaceIntent({headSha})')&&raceCli.indexOf('classifyNativeRaceIntent({headSha})')<raceCli.indexOf('classifyExploreSuccessorIntent({headSha})'), 'native World race must bind exact2bb and its tree and route before every other classifier');
for(const digest of ['1067e8974bbc6f00c28e4bdbcc55e75f70b29f7ef0e1d1e29a9430b28a629a77','f521d7f120fd732782f845c20bf1a9123740c337dd6587fe686752c8332d6f6a','67710769d4c7a91f04952430dd41c5c7ecc8aa248d3793473f9dcafdf13889e9','b93d10847a2e64eed45d933bfb465bb86005499b8bab8869adbdbef5f5324ff3','cc9eb2f07871835d6e83131f1b0437a46fc209e6285d0bf239c4bdca699d6268','112ec96d8460aa50d1ddd1e5e576bf2422882cd63ecdc004363565af13ac8f50','3ba61aa6f82fcbded76a8168deb6ce204758e7f8cdfa73235d0b39f3731c47ab'])assert(collectorVerifier.includes(`:'${digest}'`), 'native World race is missing an exact addition SHA-256: '+digest);
for(const blob of ['f07b1e3a0f09a7369658a06c2f31e68dc644b062','f73c20b42ccec65d17642aa3ed5c8ca5344ae21a','acf17ea92dd2dfd69553072b9c889f8b2c59efd7','a458050e8b6bccc90f98a9e734b8e18f7e62ffc5','d58aa99243e34fec1ec413818b655979074e5057','72c29299addb2a02e6acb7e95a33e9116dc751b7','0990f734a31660dd5a29164f5cb0068aaac91b6c','3cca60005b0069d92b692d5f1322afa3a505653b'])assert(collectorVerifier.includes(`:'${blob}'`), 'native World race is missing an exact2bb owner preimage: '+blob);
assert(collectorVerifier.includes("text(['diff','--raw','--no-abbrev','--no-renames','--no-relative','-z',NATIVE_RACE_PARENT,headSha])")&&collectorVerifier.includes('Race file must be a new regular file absent at2bb: ')&&collectorVerifier.includes('CI owner must be an in-place regular edit of its exact2bb blob: ')&&collectorVerifier.includes('Cumulative623 race delta must be the published2bb tree sources and configuration plus exactly the race paths.'), 'native World race must bind status, modes, preimages and the cumulative623 lineage, rejecting merges, renames, deletions and extra paths');
// Exactly 18 paths: the seven additions, seven CI owners and all four PR143 released-main overlay pairs together, restated here
// independently. Main is provenance only (pinned commit and tree); the overlays are inherited source evidence, never run or passed here.
const raceOverlayPins={
  'nextjs/app/product/continuous-knowledge/page.tsx':['5cca7928c2fa20390110a15dce951f0d07e5acab','3503b577127930b52bfee8202f91267842e10af1','f5cb8088ee7e1bbad3dd00caeb24dee566d111470ff11826d30f11a05f2b4885'],
  'nextjs/e2e/compiler-contract.spec.ts':['1fd3e098e4a0ef574d55faee2ac7314e033e3007','525182a048df8e2655aafbc86ae17a92b96c4e75','893c378954795546063a8ccba5848686d6f705c8e092b4890b709309ac001d6e'],
  'nextjs/e2e/public-package-proof.spec.ts':['7bcf63dbbe35e74dc0c822593c4664e8048eb295','f728e78ef4be4ace1eca37ceedbd6768bb7ae15a','88a06448bf0ac1ea71247229894256f9cef12934bb4009e6f814f976faf6eece'],
  'nextjs/lib/continuous-knowledge-page.test.ts':['6b8e08cbf5aa463d3554c0deeaa929684c135f39','247aea56b0e1e10fc1bf5a05d8ddf89f62d67abd','7a73d3e7bffea75d05e9f98502c7f869a0ca47634c1888805813f1874b12ffd1'],
};
assert(JSON.stringify(Object.keys(NATIVE_RACE_MAIN_OVERLAYS).sort())===JSON.stringify(Object.keys(raceOverlayPins).sort())&&Object.entries(raceOverlayPins).every(([p,[preimage,resolution,sha256]])=>JSON.stringify(NATIVE_RACE_MAIN_OVERLAYS[p])===JSON.stringify({preimage,resolution,sha256})), 'native World race must pin exactly the four released-main overlay preimage/resolution pairs');
assert(NATIVE_RACE_CHANGED_PATHS.length===18&&new Set(NATIVE_RACE_CHANGED_PATHS).size===18&&JSON.stringify([...NATIVE_RACE_CHANGED_PATHS])===JSON.stringify([...Object.keys(NATIVE_RACE_ADDITIONS),...NATIVE_RACE_CONFIG_PATHS,...Object.keys(raceOverlayPins)].sort())&&!NATIVE_RACE_CHANGED_PATHS.some(p=>/product-left-column/.test(p)), 'native World race profile must be exactly the 18 paths, without any other main-only change');
assert(NATIVE_RACE_MAIN_OVERLAY_PROVENANCE.pr===143&&NATIVE_RACE_MAIN_OVERLAY_PROVENANCE.mainCommit==='2065e1c7eaf28d0d944fc066a1ca9633c0df70cd'&&/^[a-f0-9]{40}$/.test(NATIVE_RACE_MAIN_OVERLAY_PROVENANCE.mainTree)&&/not executed, run or passed at the race candidate head/.test(NATIVE_RACE_MAIN_OVERLAY_PROVENANCE.status), 'released-main overlay provenance must pin the PR143 main commit and tree and stay inherited-only');
assert(collectorVerifier.includes('||Object.hasOwn(NATIVE_RACE_MAIN_OVERLAYS,p)));')&&collectorVerifier.includes('Released-main overlay must be an in-place regular edit from its exact2bb preimage to its exact main resolution blob: ')&&collectorVerifier.includes('Released-main overlay exact2bb preimage changed: ')&&collectorVerifier.includes('Released-main overlay resolution identity changed: ')&&collectorVerifier.includes('carry exactly the four released-main overlays, with no other path.'), 'native World race classification and verification must route every overlay touch on2bb and require each complete exact pair');
assert(collectorVerifier.includes('verifyNativeRaceEvent({headSha,env,event})')&&collectorVerifier.includes('pr.head?.sha!==headSha')&&collectorVerifier.includes('pr.head.repo.id!==payload.repository.id'), 'native World race admits only same-repository PR 141 at the exact event head');
assert(collectorVerifier.includes('native_race:Boolean(plan.nativeWorldRacePresentation)')&&collectorVerifier.includes("deferredGroups:['native-world-race-hosted']")&&collectorVerifier.includes("unitFiles:[],browserFiles:[],unknownPaths:[]")&&collectorVerifier.includes("pendingQualificationDebt:[...EXPLORE_REPAIR_PENDING_DEBT]"), 'native World race plan stays narrow, defers hosted execution and keeps native World debt');
assert(collectorVerifier.includes("disposition:NATIVE_RACE_DB_DISPOSITION")&&collectorVerifier.includes("'intended=true\\neligible=true\\nnative_database=false\\nnative_race=true\\n'")&&dbRehearsal.includes('      native_race: ${{ steps.scope.outputs.native_race }}\n')&&dbRehearsal.includes('NATIVE_RACE_RESULT: ${{ steps.scope.outputs.native_race }}')&&dbRehearsal.includes('decision.explicit && nativeRaceDecisionHolds({headSha:env.REPAIR_HEAD_SHA,nativeRace:env.NATIVE_RACE_RESULT,decision})'), 'DB rehearsal must take the explicit head-re-derived race disposition, never a DB/transport rerun or DB inheritance');
const raceSelectorStep=repair.slice(repair.indexOf('- name: Run selector regression tests'),repair.indexOf('- name: Run browser report and screenshot regressions'));
assert(raceSelectorStep.includes("if [ '${{ steps.plan.outputs.native_race }}' = true ]; then\n            node --test scripts/db/native-world-race.test.mjs scripts/db/native-world-race-ci.test.mjs\n            node --test --test-name-pattern='native world race' scripts/repair-collector-only.test.mjs\n          elif [ '${{ steps.plan.outputs.native_database }}' = true ]"), 'native World race runs exactly its two focused contract suites and targeted race collector tests before any install');
assert(nativeGateSource.includes('verifyNativeRaceEligibility({headSha:env.HEAD_SHA})')&&nativeGateSource.includes('nativeRaceLineageFailures(plan,proof)')&&nativeGateSource.includes("nativeWorldRaceHostedCases:'not executed by Repair; owned by the dedicated native-world-race workflow'"), 'final gate must re-derive the race source, event and lineage and never claim hosted execution');
const raceIf="github.repository == '0ssol1620-byte/tavonel-saas-foundation' && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || (github.event_name == 'pull_request' && github.ref == 'refs/pull/141/merge' && github.event.pull_request.number == 141 && github.event.pull_request.base.ref == 'main' && github.event.pull_request.base.repo.full_name == '0ssol1620-byte/tavonel-saas-foundation' && github.event.pull_request.head.repo.full_name == '0ssol1620-byte/tavonel-saas-foundation' && github.event.pull_request.head.ref == 'codex/masterplan-checkpoint-2026-09-30'))";
assert(nativeRaceWorkflow.includes('\non:\n  workflow_dispatch:\n  pull_request:\n    branches:\n      - main\n\npermissions:\n  contents: read\n\n'), 'native World race events stay main-only manual dispatch plus PRs into main, read-only');
assert((nativeRaceWorkflow.match(/^    if: /gm)??[]).length===3&&nativeRaceWorkflow.includes(`\n    if: ${raceIf}\n`)&&nativeRaceWorkflow.includes(`\n    if: needs.classify.outputs.run_cases == 'true' && ${raceIf}\n`)&&nativeRaceWorkflow.includes(`\n    if: always() && needs.classify.outputs.run_cases == 'true' && ${raceIf}\n`), 'classifier and both race jobs admit only main dispatch or same-repository PR 141, with affected disposition gating');
assert((nativeRaceWorkflow.match(/ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/g)??[]).length===3&&(nativeRaceWorkflow.match(/ref: \$\{\{ github\.sha \}\}/g)??[]).length===3&&(nativeRaceWorkflow.match(/persist-credentials: false/g)??[]).length===6, 'Native routing and race jobs check out only exact event head and dispatch SHA');
const raceCases=nativeRaceWorkflow.slice(nativeRaceWorkflow.indexOf('        case:\n'),nativeRaceWorkflow.indexOf('    env:\n      NWR_CASE'));
assert(JSON.stringify([...raceCases.matchAll(/^          - (\S+)$/gm)].map(m=>m[1]))===JSON.stringify(['grant_revoke','qualification_revoke','epoch','delete','same_replay','changed_replay','member_fk'])&&nativeRaceWorkflow.includes('      fail-fast: false\n'), 'race matrix is exactly the seven cases, none cancelled by a sibling');
const raceRuns=[...nativeRaceWorkflow.matchAll(/^ +run: (.+)$/gm)].map(m=>m[1]);
assert(JSON.stringify(raceRuns)===JSON.stringify(['node "$NWR_HELPER" classify-native','node "$NWR_HELPER" admit','|','node "$NWR_HELPER" stage','|','supabase db start','|','supabase db reset','node "$NWR_HELPER" capture','node "$NWR_HELPER" run-harness','node "$NWR_HELPER" finalize','node "$NWR_HELPER" admit --aggregate','node "$NWR_HELPER" aggregate --dir "$RUNNER_TEMP/native-world-race-receipts"']), 'race workflow runs verified routing, admitted helper, runner-local staging and one harness case per job');
assert(!/\b(?:npm|pnpm|npx|vitest|playwright)\b/.test(nativeRaceWorkflow)&&!nativeRaceWorkflow.includes('continue-on-error')&&!nativeRaceWorkflow.includes('secrets.')&&!nativeRaceWorkflow.includes('pull_request_target')&&!/retry/i.test(nativeRaceWorkflow), 'race workflow installs nothing broad, uses no secret, never tolerates or retries a failed step');
assert(nativeRaceWorkflow.includes('  classify:\n')&&nativeRaceWorkflow.includes('run_cases: ${{ steps.route.outputs.run_cases }}')&&nativeRaceWorkflow.includes('node "$NWR_HELPER" classify-native')&&nativeRaceWorkflow.includes("needs.classify.outputs.run_cases == 'true'"), 'Native routing must gate the matrix from a verified incremental map');
assert(nativeRaceWorkflow.includes('  aggregate:\n    needs: [classify, race]\n')&&nativeRaceWorkflow.includes('NWR_MATRIX_RESULT: ${{ needs.race.result }}')&&nativeRaceWorkflow.includes('if-no-files-found: error')&&
  nativeRaceWorkflow.includes('Upload aggregate evidence receipt')&&nativeRaceWorkflow.includes('native-world-race-aggregate-${{ github.event.pull_request.head.sha || github.sha }}')&&nativeRaceWorkflow.includes('aggregate.json'),
  'race aggregation must consume every case receipt and preserve a head-named aggregate evidence artifact');
const raceHelper=readFileSync(resolve(repo,'nextjs/scripts/db/native-world-race-ci.mjs'),'utf8');
assert(raceHelper.includes('export function nativeRaceRunDecision(')&&raceHelper.includes("intent?.classification==='intended' && intent.profile===AFFECTED_PROFILE")&&
  raceHelper.includes("disposition==='historical-input-reuse'")&&raceHelper.includes("'fresh-seven-case-native-run-required'")&&
  raceHelper.includes("if(command==='classify-native')")&&raceHelper.includes("BASE_COMMIT+'^{tree}'"),
  'Native routing must require the verified baseline map, skip only historical-input reuse and fail closed otherwise');
assert(raceHelper.includes('job:AGGREGATE_JOB'), 'Native aggregate evidence must identify its aggregate job owner');
for(const contract of ["if(expect.matrixResult!=='success') problems.push('matrix result is '","problems.push('missing receipt for '+c)","problems.push('duplicate receipt for '+r.case)",'`exactly ${CASES.length} receipts required, found ${entries.length}`',"found.push('case receipt did not pass')","'harness case mismatched, skipped or failed'","'harness reported failures'",'c.sqlRetried===false',"'run id/attempt binding mismatch'","gate:problems.length?'failed':'passed-seven-synthetic-cross-session-cases'","fullQualification:'pending',reservationExpiryCrossSession:'UNRUN'",'assert.equal(head,identity.head,'])assert(raceHelper.includes(contract), 'race aggregation must fail closed on omitted, skipped, failed or retried cases: '+contract);
assert(raceHelper.includes('NATIVE_RACE_MAIN_OVERLAY_PATHS.length===4 &&')&&raceHelper.includes('NATIVE_RACE_CHANGED_PATHS.length===18 && new Set(parts).size===18')&&raceHelper.includes("'Released-main overlay pins differ from the native World race verifier'")&&raceHelper.includes('mainOverlays:nativeRaceMainOverlayEvidence()}')&&!raceHelper.includes('NATIVE_RACE_CHANGED_PATHS.length===14')&&Object.values(raceOverlayPins).flat().every(pin=>raceHelper.includes(`'${pin}'`)), 'PR 141 race admission must assert the exact 18-path contract and restate all four released-main overlay pins');
const raceAdmit=raceHelper.indexOf("const nativeRaceSource=identity.event==='pull_request'?admitRaceSource(head,race):null;");
assert(/^import \{ classifyNativeRaceIntent, verifyNativeRaceSource, [^;]*\} from '\.\.\/repair-collector-only\.mjs';$/m.test(raceHelper)&&raceHelper.includes('classify=classifyNativeRaceIntent, verify=verifyNativeRaceSource')&&raceHelper.includes('const intent=classify({headSha:head,exec});')&&raceHelper.includes('const source=verify({headSha:head,intent,exec});')&&raceAdmit>raceHelper.indexOf('assert.equal(head,identity.head,')&&raceAdmit<raceHelper.indexOf("BASE_COMMIT+'^{commit}'")&&raceAdmit<raceHelper.indexOf('verifySourcePins(read,plan)')&&!/^import[^;]*native-world-race/m.test(collectorVerifier), 'PR 141 race admission must run the local exact2bb classifier and source verifier before 623 ancestry, pins or hosted setup, with no import cycle');
const raceReportStep=repair.slice(repair.indexOf('- name: Run browser report and screenshot regressions'),repair.indexOf('\n  static:\n'));
const raceTests=readFileSync(resolve(repo,'nextjs/scripts/db/native-world-race-ci.test.mjs'),'utf8');
assert(raceReportStep.includes("if [ '${{ steps.plan.outputs.native_race }}' = true ]; then\n            node --test --test-name-pattern='native world race static: affected' scripts/db/native-world-race-ci.test.mjs\n          elif [ '${{ steps.plan.outputs.intake_presentation }}' = true ]")&&(raceTests.match(/^test\('native world race static: /gm)??[]).length>=3, 'native World race report step runs only the race helper static contracts, which must select actual tests, never the historical repair-scope suite');
// The exact c61 successor is additive over the unchanged exact2bb pins above: one collector proof of exact c61 parentage/tree, exactly six
// in-place CI owner edits, the cumulative 18-path2bb delta, c61 preimages, four unchanged overlays and canonical seals; the helper only delegates.
assert(collectorVerifier.includes("NATIVE_RACE_SUCCESSOR_PARENT='c61fe1a5ea7487a6819ee6f0a812a6adbd343767'")&&collectorVerifier.includes("NATIVE_RACE_SUCCESSOR_PARENT_TREE='4318378cbba223182cb3b64677d01e706460bc3b'")&&collectorVerifier.includes('export function verifyNativeRaceSuccessorSource(')&&collectorVerifier.includes('source=verifyNativeRaceCandidateSource({headSha,intent,exec,checkoutOwner:finalGate?NATIVE_RACE_FINAL_GATE_PLAN_OWNER:undefined})')&&collectorVerifier.includes('intended||=parent===NATIVE_RACE_SUCCESSOR_PARENT&&'), 'native World race successor must bind exact c61 and its tree, route c61 children only to the collector successor proof and classify every c61 race touch');
for(const contract of ['Native World race successor must be the single-parent direct child of exact c61.','Exact c61 commit parent/tree changed.','Native World race successor must edit exactly the six CI owners over c61, with no other path.','Cumulative2bb successor delta must remain exactly the 18 native World race paths.','Successor owner must be an in-place regular edit of its exact c61 blob: ','Exact c61 owner preimage bytes changed: ','verifyTrackedCheckout({repoRoot:intent.repoRoot,headSha,exec});','Released-main overlay must stay unchanged at its exact main resolution: ','Native World race successor collector seal changed: ','Native World race successor repair seal changed: ','Native World race successor final pins are pending the seal pass: '])assert(collectorVerifier.includes(contract), 'native World race successor must enforce: '+contract);
for(const seal of ['df17ab181603b3d621371555887f8564d011868e5f8739f1f6d98e70958f3d32','ca2a239a4a49c458c71ef7ab5013bfc372402c0fe25f4012f9ea286230a2d98b','d7b0dcda90b20ef5174b95a3ac15180391a673c774cc21c930ab5969638ccbb6','351b9a17218fdfded8e052c6431e725cab7cbcb44cb1c143cbf06d4b2535aeac'])assert(collectorVerifier.includes(`:'${seal}'`), 'native World race successor is missing a historical c61 owner seal: '+seal);
assert(collectorVerifier.includes('nativeWorldRaceSuccessor:successor?{kind:NATIVE_RACE_SUCCESSOR_KIND')&&collectorVerifier.includes("'nativeWorldRacePresentation','nativeWorldRaceSuccessor',")&&collectorVerifier.includes('historicalRaceParentFailure:{...NATIVE_RACE_SUCCESSOR_PARENT_FAILURE}')&&collectorVerifier.includes("hostedCases:'not executed'"), 'native World race successor plan and failed receipts add only c61 provenance and history, with lineage over the successor record');
assert(raceHelper.includes('successor=verifyNativeRaceSuccessorSource')&&raceHelper.includes('const source=verify({headSha:head,intent,exec});\n  assert.ok(isObject(source) && source.eligible===true,refusal(\'PR 141 native World race successor source refused\',source));')&&!raceHelper.includes('verifyTrackedCheckout(')&&!raceHelper.includes('race-successor-seal')&&!raceHelper.includes("'diff','--raw'"), 'PR 141 race successor admission must delegate to the collector proof with no local git proof or self-seal');
// Affected integration is additive: an incremental map from the exact verified baseline, routed before every exact profile, run through the
// unchanged runner and step outcomes, and requalified by the final gate from the head itself with its reports re-read.
assert(planner.includes("commit: '5dd95ed815719656fe09f1af10213a9ecf1119a8'")&&planner.includes("tree: 'c0773387cfffdd334076c66a1f2013a6662c6578'")&&planner.includes("'diff', '--raw', '-z', '--no-abbrev', '-M', '--no-relative'")&&planner.includes('unmapped changed endpoint: ')&&planner.includes('unsupported change status ')&&planner.includes('selected owner check is absent at head: '), 'affected map must bind the exact baseline commit/tree, map both rename endpoints and fail closed on unsupported or unmapped changes');
assert(planner.includes("process.env.RUN_REPAIR_SCOPE === '1' && process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])"), 'importing the planner map must never run the selector CLI');
assert(planner.includes("freshRunClaimed: false")&&planner.includes('NATIVE_HISTORICAL_INPUT_REUSE')&&planner.includes('nativeReuse: true'), 'only docs/UI owners may reuse historical native inputs and no fresh native run is ever claimed');
assert(raceCli.includes('classifyAffectedIntent({headSha})')&&raceCli.indexOf('classifyAffectedIntent({headSha})')<raceCli.indexOf('classifyNativeRaceIntent({headSha})')&&collectorVerifier.includes('affected_database_tests=${proof.map.databaseTests.join')&&collectorVerifier.includes("cumulativeRelease:{selector:normal.selector")&&collectorVerifier.includes("'native-world-race-fresh-run'"), 'affected heads route first, expose only mapped SQL fixtures, keep cumulative release debt separate and defer the fresh native run');
assert(nativeGateSource.includes('classifyAffectedIntent({ headSha: env.HEAD_SHA })')&&nativeGateSource.includes('affectedLineageFailures(plan, proof)')&&nativeGateSource.includes('readAffectedExecution(process.cwd(), plan)')&&collectorVerifier.includes("label:'Affected integration'")&&collectorVerifier.includes('Affected integration final plan differs from the independently recomputed current-head plan.'), 'final gate re-derives the affected head, byte-requalifies its owner plan and re-reads the selected reports');
assert(runner.includes("['e2e/world-lifecycle.spec.ts', ['1440', '390', 'reduced-motion']]")&&runner.includes('export function readAffectedExecution(workspaceRoot, plan)'), 'workspace lifecycle browser runs desktop, mobile and reduced motion; affected reports are re-read');
assert(planner.includes('export const DROPBOX_DATABASE_DEPENDENCIES')&&['connector_checkpoints','connector_sync_page_snapshots','foundation_jobs','connector_document_bindings','connector_source_suspensions'].every(name=>planner.includes(`'supabase/tests/${name}.sql': 'dropbox-connector: `))&&planner.includes('databaseDependencyReasons,')&&planner.includes('selected database fixture is absent at head: '), 'affected Dropbox owners must select their checkpoint, page-snapshot, job, binding and suspension SQL contracts with reasons, each required at head');
assert(collectorVerifier.includes("git(['diff','--cached','--name-only','--no-relative','-z',headSha])")&&collectorVerifier.includes("const allowed=owner?new Set(['nextjs/repair-plan.json']):new Set();")&&collectorVerifier.includes('Affected final gate refuses a preexisting nextjs/repair-receipt.json')&&collectorVerifier.includes("throw Error('Affected integration final-gate owner output refused: '+proof.reason)"), 'affected admission rejects index-only drift and pre-exempts only the regular owner plan, never a receipt, before the final gate reads or writes');
// The cumulative-selection injection exists for API tests only: both gate entry points must rerun the real selector.
assert(collectorVerifier.includes('const proof=verifyAffectedEligibility({headSha:process.env.HEAD_SHA,intent:affected});')&&!nativeGateSource.includes('selectNormal')&&(collectorVerifier.match(/selectNormal/g)??[]).length===5, 'affected final gate never injects the cumulative selection');
assert(dropboxRace.includes('if(observed)return observed;')&&dropboxRaceTests.includes('Dropbox default wait hands the observed holder PID'), 'Dropbox race default wait must hand the observed holder PID to the blocker check');
const affectedSelectorStep=repair.slice(repair.indexOf('- name: Run selector regression tests'),repair.indexOf('- name: Run browser report and screenshot regressions'));
assert(affectedSelectorStep.includes("elif [ '${{ steps.plan.outputs.affected }}' = true ]; then\n            node --test --test-name-pattern='^affected ' scripts/repair-scope.test.mjs scripts/repair-collector-only.test.mjs scripts/db/native-world-race-ci.test.mjs\n          else")&&raceReportStep.includes("elif [ '${{ steps.plan.outputs.affected }}' = true ]; then\n            node --test --test-name-pattern='native world race static: affected' scripts/db/native-world-race-ci.test.mjs\n          else"), 'affected selector and report routes run after every exact profile and before the normal fallback');
// A name filter that matched nothing would pass vacuously: each focused owner suite must carry actual affected tests.
for(const suite of ['nextjs/scripts/repair-scope.test.mjs','nextjs/scripts/repair-collector-only.test.mjs'])assert((readFileSync(resolve(repo,suite),'utf8').match(/^test\('affected /gm)??[]).length>=2, 'affected selector pattern must select actual tests in '+suite);
assert((readFileSync(resolve(repo,'nextjs/scripts/db/native-world-race-ci.test.mjs'),'utf8').match(/^test\('affected /gm)??[]).length>=1 && /test\('native world race static: affected /.test(readFileSync(resolve(repo,'nextjs/scripts/db/native-world-race-ci.test.mjs'),'utf8')), 'affected native selector and report patterns must select actual tests');
assert(repair.includes('run: pnpm install --frozen-lockfile')&&repair.includes('run: pnpm scan:secrets')&&repair.includes('run: pnpm check')&&repair.includes('run: pnpm exec next build')&&!/run: pnpm (?:run )?build\b/.test(repair), 'frozen install, secrets, global type/lint and the direct browser build (no full Vitest prehook) stay unchanged');
assert(raceHelper.includes('export function admitAffectedSource(')&&raceHelper.indexOf('const baselineIntent=classifyAffected({headSha:head,exec});')<raceHelper.indexOf('const intent=classify({headSha:head,exec});')&&raceHelper.includes('classifyAffected=classifyAffectedIntent, affected=verifyAffectedSource'), 'PR 141 race admission routes verified-baseline descendants to the collector affected proof before any exact race increment');
// Ordinary Home admission, restated independently: one finite thirty-one-path owner with ten direct suites (the mobile-view TSX is
// registered above) and one browser suite, a single shared-map row for exactly 1440, 390, 360 and reduced-motion. The exact CSS owner adds one reviewed stylesheet overlap. No legacy Home profile.
const homePaths=['components/compile-stage-player.frame-strings.json','components/compile-stage-player.mobile-view.test.tsx','components/compile-stage-player.tsx',
  'components/landing-v2/evidence-connector.tsx','components/landing-v2/film-reading-layer.module.css','components/landing-v2/hero-actions.tsx','components/landing-v2/hero-film-disclosure.tsx',
  'components/landing-v2/hero-film.tsx','components/landing-v2/hero-source-card.test.tsx','components/landing-v2/hero-source-card.tsx','components/landing-v2/landing-analytics.tsx',
  'components/landing-v2/home-reader-guide.tsx','components/landing-v2/landing-hero.module.css','components/landing-v2/landing-page.tsx','components/landing-v2/source-region.tsx','e2e/landing-v2.spec.ts',
  'lib/film-motion-control.test.ts','lib/home-evidence-view.test.ts','lib/home-evidence-view.ts','lib/home-player-main304-parity.test.ts','lib/landing-v2-page.test.ts',
  'lib/landing-v2-proof.ts','lib/landing-v2-runtime.test.ts','lib/landing-v2-runtime.ts','lib/landing-v2-snapshot.json','lib/one-path-contract.test.ts',
  'public/fonts/wanted-sans-ko-home-400.woff2','public/fonts/wanted-sans-ko-home-510.woff2','public/fonts/wanted-sans-latin-core.woff2',
  'public/film/poster-1-t8.16-pane1-684x855.avif','public/film/poster-1-t8.16-pane1-684x855.webp'];
const homeSuites=['components/compile-stage-player.mobile-view.test.tsx','components/landing-v2/hero-source-card.test.tsx','lib/home-evidence-view.test.ts','lib/landing-v2-page.test.ts',
  'lib/one-path-contract.test.ts','lib/film-motion-control.test.ts','lib/marketing-analytics.test.ts','lib/home-player-main304-parity.test.ts','lib/landing-v2-runtime.test.ts','lib/copy-trust-guard.test.ts'];
const homeOwners=AFFECTED_GROUPS.filter(owner=>owner.group==='home-landing'),[homeOwner]=homeOwners;
const homeCssPaths=['components/landing-v2/landing-hero.module.css','app/tavonel.css','lib/home-reader-heading-css-contract.test.ts','lib/home-reader-heading-css-registration.test.ts',
  'scripts/fixtures/home-reader-heading-css-baseline.json','scripts/repair-scope.mjs'];
const homeCssSuites=['lib/home-reader-heading-css-contract.test.ts','lib/home-reader-heading-css-registration.test.ts'];
const homeCssOwners=AFFECTED_GROUPS.filter(owner=>owner.group==='home-reader-heading-css'),[homeCssOwner]=homeCssOwners;
assert(JSON.stringify(HOME_AFFECTED_PATHS)===JSON.stringify(homePaths)&&JSON.stringify(HOME_AFFECTED_UNIT_FILES)===JSON.stringify(homeSuites)&&HOME_AFFECTED_BROWSER_FILE==='e2e/landing-v2.spec.ts'
  &&homeOwners.length===1&&JSON.stringify(homeOwner.unitFiles)===JSON.stringify(homeSuites)&&JSON.stringify(homeOwner.browserFiles)===JSON.stringify(['e2e/landing-v2.spec.ts'])
  &&!homeOwner.nativeReuse&&!homeOwner.selector&&!homeOwner.worker&&!homeOwner.database&&!homeOwner.databaseTests.length
  &&homePaths.every(p=>AFFECTED_GROUPS.filter(owner=>owner.match.test('nextjs/'+p)).map(owner=>owner.group).join()===(p==='components/landing-v2/landing-hero.module.css'?'home-landing,home-reader-heading-css':'home-landing'))
  &&homePaths.length===31&&new Set(homePaths).size===31&&!homePaths.includes('lib/marketing-analytics.test.ts')
  &&['components/landing-v2/other.tsx','components/landing-v2/hero-actions.test.tsx','components/compile-stage-player.test.tsx','e2e/landing-v2-extra.spec.ts','lib/home-evidence-view.tsx','components/landing-v2/landing-hero.css',
    'lib/film-motion-control.ts','lib/marketing-analytics.test.ts'].every(p=>!homeOwner.match.test('nextjs/'+p))
  &&(sharedMap.match(/landing-v2/g)??[]).length===1&&sharedMap.includes("\n  ['e2e/landing-v2.spec.ts', ['1440', '390', '360', 'reduced-motion']],")
  &&!AFFECTED_GROUPS.some(owner=>(/^home-/.test(owner.group)&&!['home-landing','home-reader-heading-css'].includes(owner.group))||/legacy/.test(owner.group)), 'Home retains its exact thirty-one-path owner, ten suites and four-project browser row with only the exact reader stylesheet overlap');
assert(homeCssOwners.length===1&&JSON.stringify(HOME_READER_HEADING_CSS_AFFECTED_PATHS)===JSON.stringify(homeCssPaths)
  &&JSON.stringify(HOME_READER_HEADING_CSS_AFFECTED_UNIT_FILES)===JSON.stringify(homeCssSuites)&&JSON.stringify(homeCssOwner.unitFiles)===JSON.stringify(homeCssSuites)
  &&!homeCssOwner.browserFiles.length&&!homeCssOwner.databaseTests.length&&!homeCssOwner.nativeReuse&&!homeCssOwner.selector&&!homeCssOwner.worker&&!homeCssOwner.database
  &&homeCssPaths.every(p=>homeCssOwner.match.test('nextjs/'+p))&&homePaths.filter(p=>homeCssOwner.match.test('nextjs/'+p)).join()==='components/landing-v2/landing-hero.module.css'
  &&homeCssPaths.every(p=>AFFECTED_GROUPS.filter(owner=>owner.match.test('nextjs/'+p)).map(owner=>owner.group).sort().join()===(p==='components/landing-v2/landing-hero.module.css'?'home-landing,home-reader-heading-css':p==='scripts/repair-scope.mjs'?'ci-selector,home-reader-heading-css':p==='scripts/fixtures/home-reader-heading-css-baseline.json'?'ci-selector,home-reader-heading-css':'home-reader-heading-css'))
  &&['app/globals.css','app/tavonel.scss','app/tavonel.css.bak','components/landing-v2/other.module.css','lib/home-reader-heading-css-contract.ts','scripts/fixtures/other.json','scripts/repair-scope.test.mjs'].every(p=>!homeCssOwner.match.test('nextjs/'+p)),
  'Reader heading CSS owner must retain its exact six paths, two portable suites, no new execution lane and only the finite Home/CI overlaps');
const ciNodeSuites=['lib/repair-node-evidence.test.mjs','lib/repair-node-gate-receipt.test.ts'];
const ciNodeOwners=AFFECTED_GROUPS.filter(owner=>owner.group==='ci-selector');
assert(REPAIR_NODE_EVIDENCE_CONTRACT_FILE===ciNodeSuites[0]&&REPAIR_NODE_GATE_RECEIPT_CONTRACT_FILE===ciNodeSuites[1]
  &&ciNodeOwners.length===3&&ciNodeOwners.every(owner=>JSON.stringify(owner.unitFiles)===JSON.stringify(ciNodeSuites)&&owner.selector&&!owner.browserFiles.length&&!owner.databaseTests.length&&!owner.worker&&!owner.database&&!owner.nativeReuse)
  &&ciNodeSuites.every(p=>ciNodeOwners.filter(owner=>owner.match.test('nextjs/'+p)).length===1)
  &&['lib/repair-node-evidence.test.ts','lib/repair-node-gate-receipt.test.mjs','lib/repair-node-gate-receipt.ts'].every(p=>!ciNodeOwners.some(owner=>owner.match.test('nextjs/'+p))),
  'CI selector keeps exactly the registered Node evidence and Vitest gate receipt contracts, with finite endpoints and no product neighbor admission');
// Current compile, navigation and version comparison ownership is finite and restated independently.
const currentOwnerBindings = [
  // EN-0c benchmarks path mask, plus the 2026-11-10 public-copy cleanup: nine exact paths selecting eight direct suites, no browser suite.
  { group: 'benchmarks-path-mask', paths: ['app/arena/opengraph-image.tsx', 'app/benchmarks/page.tsx', 'app/research/notes/opengraph-image.tsx', 'content/benchmarks/model-arena-20260903.json', 'lib/benchmarks-page.test.ts', 'lib/model-arena-artifact-builder.test.ts', 'lib/model-arena-page-data.test.ts', 'lib/model-arena-page-data.ts', 'scripts/benchmarks/build-model-arena-artifact.mjs'],
    exportedPaths: BENCHMARKS_PATH_MASK_AFFECTED_PATHS, suites: ['lib/benchmark-registry.test.ts', 'lib/benchmarks-page.test.ts', 'lib/brand-copy.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/og-card-frame.test.ts', 'lib/public-copy-purge.test.ts', 'lib/seo-surface.test.ts', 'lib/trust-page-answers.test.ts'], exportedSuites: BENCHMARKS_PATH_MASK_AFFECTED_UNIT_FILES,
    neighbors: ['app/benchmarks/page.ts', 'app/benchmarks/gdp-pdf/page.tsx', 'lib/model-arena-page-data.tsx', 'components/benchmarks/arena-chart.tsx', 'content/benchmarks/model-arena-20260904.json', 'app/research/opengraph-image.tsx', 'lib/public-copy-purge.ts'] },
  // OCR_PAGES_INCOMPLETE: five exact paths selecting three direct suites, no browser suite.
  // e2e/operations-p0.spec.ts joined on 2026-12-09 (WO-CEILING-2): it asserts the live splitPartMaxBytes, so the
  // ceiling flip moves it with lib/operations-p0.ts. Path only — the Product QA lane runs the spec, not this one.
  { group: 'ocr-pages-incomplete-code', paths: ['lib/operations-p0.test.ts', 'lib/operations-p0.ts', 'lib/processing-receipts.test.ts', 'lib/processing-receipts.ts', 'e2e/operations-p0.spec.ts'],
    exportedPaths: OCR_PAGES_INCOMPLETE_AFFECTED_PATHS, suites: ['lib/documents-route.test.ts', 'lib/operations-p0.test.ts', 'lib/processing-receipts.test.ts'], exportedSuites: OCR_PAGES_INCOMPLETE_AFFECTED_UNIT_FILES,
    neighbors: ['lib/operations-p0.tsx', 'lib/processing-receipts-v2.ts', 'app/api/operations/p0/credits/release/route.ts', 'e2e/operations-p0-alt.spec.ts'] },
  // PR #151 service truth: nine exact paths selecting six direct suites, no browser suite.
  { group: 'pr151-service-truth', paths: ['app/api/documents/route.ts', 'lib/documents-route.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/pipeline.test.ts', 'lib/pipeline.ts', 'lib/r2-synthetic-canary.test.ts', 'lib/r2-synthetic-canary.ts', 'lib/workspace-onboarding.test.ts', 'lib/workspace-onboarding.ts'],
    exportedPaths: PR151_SERVICE_TRUTH_AFFECTED_PATHS, suites: ['lib/api-error-codes.test.ts', 'lib/documents-route.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/pipeline.test.ts', 'lib/r2-synthetic-canary.test.ts', 'lib/workspace-onboarding.test.ts'], exportedSuites: PR151_SERVICE_TRUTH_AFFECTED_UNIT_FILES,
    neighbors: ['app/api/documents/[id]/route.ts', 'lib/pipeline.tsx', 'lib/r2-synthetic-canary-2.ts', 'lib/workspace-onboarding.test.tsx', 'lib/api-error-codes.ts'] },
  // PR #141 fix round 4 (review 3, CI-TI-1): seven exact OpenAPI suites, each selecting all seven.
  { group: 'pr141-fix-round-4', paths: ['lib/openapi-compile-jobs.switch-off.test.ts', 'lib/openapi-compile-jobs.test.ts', 'lib/openapi-completeness.switch-off.test.ts', 'lib/openapi-completeness.test.ts', 'lib/openapi-response-shape.switch-off.test.ts', 'lib/openapi-routes.switch-off.test.ts', 'lib/openapi-routes.test.ts'],
    exportedPaths: FIX_ROUND_4_AFFECTED_PATHS, suites: ['lib/openapi-compile-jobs.switch-off.test.ts', 'lib/openapi-compile-jobs.test.ts', 'lib/openapi-completeness.switch-off.test.ts', 'lib/openapi-completeness.test.ts', 'lib/openapi-response-shape.switch-off.test.ts', 'lib/openapi-routes.switch-off.test.ts', 'lib/openapi-routes.test.ts'], exportedSuites: FIX_ROUND_4_AFFECTED_UNIT_FILES,
    neighbors: ['lib/openapi-routes.switch-off.test.tsx', 'lib/openapi-completeness-2.test.ts', 'lib/openapi-response-shape.test.ts'] },
  { group: 'compile-source-observations', paths: ['app/api/collections/compile/route.ts', 'lib/collection-compile-run.ts', 'lib/collection-compile-run.test.ts', 'lib/compile-job-worker.ts', 'lib/compile-job-worker.test.ts', 'lib/compile-job-retry.ts', 'lib/compile-job-retry.test.ts', 'lib/collection-compile-source-observations.test.mjs'],
    exportedPaths: COMPILE_SOURCE_OBSERVATIONS_AFFECTED_PATHS, suites: ['lib/collection-compile-run.test.ts', 'lib/compile-job-worker.test.ts', 'lib/compile-job-retry.test.ts', 'lib/collection-compile-source-observations.test.mjs'], exportedSuites: COMPILE_SOURCE_OBSERVATIONS_AFFECTED_UNIT_FILES,
    neighbors: ['app/api/collections/compile-other/route.ts', 'lib/collection-compile-source-observations.ts', 'lib/compile-job-worker-other.ts'] },
  { group: 'world-explorer-navigation', paths: ['components/world-explorer.tsx', 'components/world-explorer.module.css', 'lib/world-explorer-navigation.ts', 'lib/world-explorer-navigation.test.ts'],
    exportedPaths: WORLD_EXPLORER_NAVIGATION_AFFECTED_PATHS, suites: ['lib/world-explorer-navigation.test.ts'], exportedSuites: WORLD_EXPLORER_NAVIGATION_AFFECTED_UNIT_FILES,
    neighbors: ['components/world-explorer-other.tsx', 'lib/world-explorer-navigation.test.mjs', 'lib/world-read-model.ts'] },
  { group: 'world-version-diff', paths: ['lib/world-version-diff.ts', 'lib/world-version-diff.test.ts', 'components/world-version-diff.tsx', 'components/world-version-diff.module.css', 'lib/world-version-diff-view.ts', 'lib/world-version-diff-view.test.ts', 'lib/world-version-comparison-binding.test.ts'],
    exportedPaths: WORLD_VERSION_DIFF_AFFECTED_PATHS, suites: ['lib/world-version-diff.test.ts', 'lib/world-version-diff-view.test.ts', 'lib/world-version-comparison-binding.test.ts'], exportedSuites: WORLD_VERSION_DIFF_AFFECTED_UNIT_FILES,
    neighbors: ['components/world-version-diff-other.tsx', 'lib/world-version-diff-view.test.mjs', 'lib/world-read-model.ts'] },
  // PR #141 fix (2026-10-16): ten exact intake-approval-rollout paths, ten direct suites.
  { group: 'intake-approval-rollout',
    paths: ['lib/api-error-codes.ts', 'lib/corpus-batching.test.ts', 'lib/intake-approval-rollout.ts', 'lib/intake-approval-rollout-off.test.ts',
      'lib/openapi-response-shape.test.ts', 'lib/production-hardening.test.ts', 'lib/upload-confirm-route.test.ts',
      'lib/upload-release-route.test.ts', 'lib/usage-pricing.test.ts', 'lib/workspace-compile-floor-and-ceiling.test.ts'],
    exportedPaths: INTAKE_APPROVAL_ROLLOUT_AFFECTED_PATHS,
    suites: ['lib/api-error-codes.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/corpus-batching.test.ts', 'lib/intake-approval-rollout-off.test.ts',
      'lib/openapi-response-shape.test.ts', 'lib/production-hardening.test.ts', 'lib/upload-confirm-route.test.ts',
      'lib/upload-release-route.test.ts', 'lib/usage-pricing.test.ts', 'lib/workspace-compile-floor-and-ceiling.test.ts'],
    exportedSuites: INTAKE_APPROVAL_ROLLOUT_AFFECTED_UNIT_FILES,
    neighbors: ['lib/api-error-codes.test.ts', 'lib/intake-approval-rollout-on.test.ts', 'lib/upload-transfer.test.ts', 'lib/usage-pricing.ts'] },
];
// Solutions proof: four exact paths, three direct suites and the one 1440 solutions browser suite.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'solutions-proof'), [owner] = owners;
  const paths = ['app/solutions/[slug]/page.tsx', 'app/solutions/solution-workflow-proof.tsx', 'lib/solution-proof-picks.ts', 'lib/solution-workflows.test.ts'];
  const suites = ['lib/copy-trust-guard.test.ts', 'lib/output-escaping.test.ts', 'lib/solution-workflows.test.ts'], browsers = ['e2e/solutions-workflows.spec.ts'];
  assert(owners.length === 1 && JSON.stringify(SOLUTIONS_PROOF_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(SOLUTIONS_PROOF_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && JSON.stringify(SOLUTIONS_PROOF_AFFECTED_BROWSER_FILES) === JSON.stringify(browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test('nextjs/' + p))
    && ['app/solutions/[slug]/layout.tsx', 'app/solutions/page.tsx', 'app/solutions/solution-workflow-proof.test.tsx'].every(p => !owner.match.test('nextjs/' + p))
    && runner.includes("['e2e/solutions-workflows.spec.ts', ['1440']]"),
    'Solutions proof owner must keep its four exact paths, three direct suites and the 1440 solutions browser suite');
}
// Conversion public (2026-11-09): seven exact paths, six direct suites, no browser suite of its own.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'conversion-public'), [owner] = owners;
  const paths = ['app/pricing/opengraph-image.tsx', 'app/reproducibility/opengraph-image.tsx', 'components/own-files-cta.tsx',
    'lib/own-files-cta.test.ts', 'lib/plan-limit-fit.ts', 'lib/public-copy-purge.test.ts', 'lib/trial-allowance.test.ts'];
  const suites = ['lib/og-card-frame.test.ts', 'lib/own-files-cta.test.ts', 'lib/plan-limit-fit.test.ts', 'lib/public-copy-purge.test.ts',
    'lib/seo-surface.test.ts', 'lib/trial-allowance.test.ts'];
  assert(owners.length === 1 && JSON.stringify(CONVERSION_PUBLIC_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(CONVERSION_PUBLIC_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && !owner.browserFiles.length && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test('nextjs/' + p) && existsSync(resolve(repo, 'nextjs', p)))
    && suites.every(s => existsSync(resolve(repo, 'nextjs', s)))
    && ['app/evidence/opengraph-image.tsx', 'lib/plan-limit-fit.test.ts', 'components/own-files-cta.module.css'].every(p => !owner.match.test('nextjs/' + p)),
    'Conversion public owner must keep its seven exact paths and six direct suites');
}
// Evidence viewer overlay: one exact stylesheet, its direct suite and the world-lifecycle browser suite.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'evidence-viewer-overlay'), [owner] = owners;
  const paths = ['components/pdf-evidence-viewer.module.css'], suites = ['lib/pdf-evidence-viewer.test.ts'], browsers = ['e2e/world-lifecycle.spec.ts'];
  assert(owners.length === 1 && JSON.stringify(EVIDENCE_VIEWER_OVERLAY_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(EVIDENCE_VIEWER_OVERLAY_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && JSON.stringify(EVIDENCE_VIEWER_OVERLAY_AFFECTED_BROWSER_FILES) === JSON.stringify(browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test('nextjs/' + p))
    && ['components/pdf-evidence-viewer.tsx', 'components/pdf-evidence-viewer.module.css.bak'].every(p => !owner.match.test('nextjs/' + p))
    && runner.includes("['e2e/world-lifecycle.spec.ts', ['1440', '390', 'reduced-motion']]"),
    'Evidence viewer overlay owner must keep its one exact stylesheet, its direct suite and the world-lifecycle browser suite');
}
// Launch QA Product QA repins: seven exact paths, the compile-stage suite and two mapped browser suites.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'launch-qa-product-repins'), [owner] = owners;
  const paths = ['components/compile-stage.test.tsx', 'components/compile-stage.tsx', 'e2e/change-inbox.spec.ts',
    'e2e/landing-hero-film-loading.spec.ts', 'e2e/pipeline-board.spec.ts', 'e2e/workspace-admission-state.spec.ts', 'e2e/workspace-preflight-audit.spec.ts'];
  const suites = ['components/compile-stage.test.tsx'], browsers = ['e2e/landing-hero-film-loading.spec.ts', 'e2e/workspace-source-observation.spec.ts'];
  assert(owners.length === 1 && JSON.stringify(LAUNCH_QA_PRODUCT_REPINS_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(LAUNCH_QA_PRODUCT_REPINS_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && JSON.stringify(LAUNCH_QA_PRODUCT_REPINS_AFFECTED_BROWSER_FILES) === JSON.stringify(browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test('nextjs/' + p))
    && ['components/compile-stage-player.tsx', 'e2e/change-inbox.spec.ts.bak', 'e2e/detail-integrity.spec.ts'].every(p => !owner.match.test('nextjs/' + p))
    && runner.includes("['e2e/landing-hero-film-loading.spec.ts', ['390']]") && runner.includes("['e2e/workspace-source-observation.spec.ts', ['1440']]"),
    'Launch QA Product QA repins owner must keep its six exact paths, the compile-stage suite and its two mapped browser suites');
}
// paper-product.css route ownership: two exact components, three direct suites and the Explore and Pricing browser suites.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'paper-product-route-css'), [owner] = owners;
  const paths = ['components/explore/explore-stage.tsx', 'components/pricing-page-client.tsx'];
  const suites = ['lib/brand-copy.test.ts', 'lib/explore-story.test.ts', 'lib/pricing-plan-overview.test.ts'], browsers = ['e2e/explore.spec.ts', 'e2e/pricing-plan-overview.spec.ts'];
  assert(owners.length === 1 && JSON.stringify(PAPER_PRODUCT_ROUTE_CSS_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(PAPER_PRODUCT_ROUTE_CSS_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && JSON.stringify(PAPER_PRODUCT_ROUTE_CSS_AFFECTED_BROWSER_FILES) === JSON.stringify(browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test('nextjs/' + p))
    && ['components/explore/explore-stage-2.tsx', 'components/pricing-page-client.test.tsx'].every(p => !owner.match.test('nextjs/' + p))
    && runner.includes("['e2e/explore.spec.ts', ['1440']]") && runner.includes("['e2e/pricing-plan-overview.spec.ts', ['1440', '390']]"),
    'paper-product.css route owner must keep its two exact components, three direct suites and the Explore and Pricing browser suites');
}
// PR #141 fix round 3: fourteen exact paths, their direct suites and the site chrome browser suite.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'pr141-fix-round-3'), [owner] = owners;
  const paths = ['app/api/openapi/route.ts','app/api/v1/connections/[id]/sync/route.ts','app/api/v1/oauth-connectors/viewer-links/revoke/route.ts','app/chrome-v2.css','lib/connector-oauth-adapters.switch-off.test.ts','lib/connector-oauth-route.test.ts','lib/connector-oauth-store.test.ts','lib/connector-oauth-store.ts','lib/google-drive-viewer-link-off.test.ts','lib/pricing-plan-overview.test.ts','lib/sync-worker.switch-off.test.ts','lib/upload-confirm-route.switch-off.test.ts','lib/upload-release-route.switch-off.test.ts','public/developer/README.md'];
  const suites = ['lib/brand-marks.test.ts','lib/connector-oauth-adapters.switch-off.test.ts','lib/connector-oauth-callback-route.test.ts','lib/connector-oauth-route.test.ts','lib/connector-oauth-store.test.ts','lib/developer-distribution.test.ts','lib/google-drive-viewer-link-off.test.ts','lib/google-drive-viewer-link-request.test.ts','lib/intake-approval-rollout-off.test.ts','lib/openapi-completeness.test.ts','lib/openapi-contract.test.ts','lib/openapi-response-shape.test.ts','lib/openapi-routes.test.ts','lib/pricing-plan-overview.test.ts','lib/secret-scan.test.ts','lib/sync-worker.switch-off.test.ts','lib/upload-confirm-route.switch-off.test.ts','lib/upload-release-route.switch-off.test.ts','lib/visual-refinement.test.ts'], browsers = ['e2e/site-chrome-v2.spec.ts'];
  assert(owners.length === 1 && JSON.stringify(FIX_ROUND_3_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(FIX_ROUND_3_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && JSON.stringify(FIX_ROUND_3_AFFECTED_BROWSER_FILES) === JSON.stringify(browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test('nextjs/' + p))
    && ['app/chrome-v2.css.bak', 'lib/sync-worker.switch-off.test.tsx', 'public/developer/README.mdx'].every(p => !owner.match.test('nextjs/' + p))
    && runner.includes("['e2e/site-chrome-v2.spec.ts', ['1440', '390']]"),
    'PR #141 fix round 3 owner must keep its fourteen exact paths, their direct suites and the site chrome browser suite');
}
// PR #141's merge of main bcba7173: thirty exact repository paths, their direct suites and six browser suites.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'pr141-main-merge-bcba7173'), [owner] = owners;
  const paths = ['.gitattributes', 'nextjs/app/ko/page.tsx', 'nextjs/app/page.tsx', 'nextjs/app/research/notes/page.tsx', 'nextjs/components/landing-v2/home-measures.module.css', 'nextjs/components/landing-v2/home-measures.tsx', 'nextjs/components/public-package-proof.module.css', 'nextjs/content/evidence/public-claims-pack.json', 'nextjs/e2e/home-measures.spec.ts', 'nextjs/e2e/overflow-audit.spec.ts', 'nextjs/lib/compile-stages.ts', 'nextjs/lib/db-rehearsal-workflow.test.ts', 'nextjs/lib/design-tokens.test.ts', 'nextjs/lib/evidence-record.ts', 'nextjs/lib/home-measures.test.ts', 'nextjs/lib/home-measures.ts', 'nextjs/lib/landing-v2-copy.ts', 'nextjs/lib/locked-film-assets.json', 'nextjs/lib/trust-page-answers.test.ts', 'nextjs/public/film/README.md', 'nextjs/public/film/poster-1-t3.00-2x.webp', 'nextjs/public/film/poster-1-t3.00.webp', 'nextjs/public/film/poster-2-t17.96-2x.webp', 'nextjs/public/film/poster-2-t17.96.webp', 'nextjs/public/film/poster-3-t17.96-2x.webp', 'nextjs/public/film/poster-3-t17.96.webp', 'nextjs/public/film/poster-4-t17.96-2x.webp', 'nextjs/public/film/poster-4-t17.96.webp', 'nextjs/public/research/receipts/R-01-recovery-counterfactual-olmocr-2026-08-08.json', 'nextjs/public/research/receipts/R-02-knowledge-compilation-properties-2026-08-08.json', 'nextjs/public/research/receipts/R-03-olmocr-bench-evaluation-2026-08-04.json', 'nextjs/scripts/journey/real-auth-ci-journey.mjs'];
  const suites = ['components/compile-stage-player.mobile-view.test.tsx', 'lib/benchmarks-page.test.ts', 'lib/brand-copy.test.ts', 'lib/category-guide.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/db-rehearsal-workflow.test.ts', 'lib/design-tokens.test.ts', 'lib/docs-navigation.test.ts', 'lib/gdp-pdf-page-data.test.ts', 'lib/journey-acceptance.test.ts', 'lib/ko-terms.test.ts', 'lib/landing-experiments.test.ts', 'lib/landing-v2-copy.test.ts', 'lib/landing-v2-evidence.test.ts', 'lib/landing-v2-hero-copy.test.ts', 'lib/landing-v2-hero-statement.test.ts', 'lib/landing-v2-outcome-ia.test.ts', 'lib/landing-v2-page.test.ts', 'lib/landing-v2-proof-scene.test.ts', 'lib/landing-v2-recompile.test.ts', 'lib/landing-v2-runtime.test.ts', 'lib/landing-v2-sources.test.ts', 'lib/landing-v2-start.test.ts', 'lib/landing-v2-traceability.test.ts', 'lib/landing-v2-trust.test.ts', 'lib/landing-v2-use.test.ts', 'lib/landing-v2-why.test.ts', 'lib/one-path-contract.test.ts', 'lib/page-seo.test.ts', 'lib/product-claims-sync.test.ts', 'lib/prohibited-phrases.test.ts', 'lib/public-copy-purge.test.ts', 'lib/seo-surface.test.ts', 'lib/site-nav-model.test.ts', 'lib/trust-page-answers.test.ts'];
  const browsers = ['e2e/hero-home-responsive.spec.ts', 'e2e/home-measures.spec.ts', 'e2e/landing-v2.spec.ts', 'e2e/overflow-audit.spec.ts', 'e2e/production-hardening.spec.ts', 'e2e/public-package-proof.spec.ts'];
  assert(owners.length === 1 && JSON.stringify(PR141_MAIN_MERGE_BCBA_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(PR141_MAIN_MERGE_BCBA_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && JSON.stringify(PR141_MAIN_MERGE_BCBA_AFFECTED_BROWSER_FILES) === JSON.stringify(browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test(p))
    && ['nextjs/.gitattributes', '.gitattributes.bak', 'nextjs/app/page.tsx.bak', 'nextjs/public/film/poster-5-t17.96.webp'].every(p => !owner.match.test(p))
    && runner.includes("['e2e/home-measures.spec.ts', ['1440']]") && runner.includes("['e2e/overflow-audit.spec.ts', ['audit']]"),
    'PR #141 main merge bcba7173 owner must keep its exact paths, their direct suites and six browser suites');
}
// B-01 (2026-10-19): the UX program's four finite owners, restated independently: exact paths, direct suites, browser suites with
// their reviewed project rows, no neighbour admission and no lane flag. Plus the reviewed package.json postimage.
for (const binding of [
  { group: 'ux-billing-checkout', prefix: 'nextjs/', exportedPaths: UX_BILLING_CHECKOUT_AFFECTED_PATHS, exportedSuites: UX_BILLING_CHECKOUT_AFFECTED_UNIT_FILES,
    exportedBrowsers: UX_BILLING_CHECKOUT_AFFECTED_BROWSER_FILES,
    paths: ['app/api/access/bootstrap/route.ts', 'app/api/compile-jobs/route.test.ts', 'app/api/compile-jobs/route.ts', 'app/api/internal/billing/gate-enforce/route.ts', 'components/checkout-intent-notice.tsx', 'e2e/fixtures/paddle-fixture.ts', 'e2e/login-capability.spec.ts', 'e2e/self-serve-journey.spec.ts', 'lib/access-bootstrap-admission.test.ts', 'lib/activation-policy.ts', 'lib/billing-binding.test.ts', 'lib/billing-binding.ts', 'lib/checkout-intent.test.ts', 'lib/checkout-intent.ts', 'lib/commercial-state.test.ts', 'lib/cta-truth.test.ts', 'lib/customer-data-admission.test.ts', 'lib/entitlement-wait.test.ts', 'lib/entitlement-wait.ts', 'lib/paddle-billing-event.test.ts', 'lib/paddle-billing-event.ts', 'lib/processing-consent-panel.test.ts', 'lib/processing-workspace-grant.test.ts', 'lib/processing-workspace-grant.ts', 'lib/self-service-trial-compile-capacity.test.ts', 'lib/self-service-trial-device-rotation.test.ts', 'lib/self-service-trial.ts', 'lib/use-checkout.test.ts', 'lib/use-checkout.ts'],
    suites: ['app/api/compile-jobs/route.test.ts', 'lib/access-bootstrap-admission.test.ts', 'lib/billing-binding.test.ts', 'lib/billing-gate-enforce-route.test.ts', 'lib/brand-copy.test.ts', 'lib/checkout-customer-data-gate.test.ts', 'lib/checkout-intent.test.ts', 'lib/checkout-policy.test.ts', 'lib/commercial-state.test.ts', 'lib/cta-truth.test.ts', 'lib/customer-data-admission.test.ts', 'lib/customer-data-live-path.test.ts', 'lib/entitlement-wait.test.ts', 'lib/landing-v2-use.test.ts', 'lib/operations.test.ts', 'lib/paddle-billing-event.test.ts', 'lib/page-seo.test.ts', 'lib/pilot-evaluation-worksheet.test.ts', 'lib/processing-consent-panel.test.ts', 'lib/processing-workspace-grant.test.ts', 'lib/production-posture.test.ts', 'lib/public-status.test.ts', 'lib/scoped-admission-boundaries.test.ts', 'lib/self-service-trial-compile-capacity.test.ts', 'lib/self-service-trial-device-rotation.test.ts', 'lib/status-route-contract.test.ts', 'lib/use-checkout.test.ts'],
    browsers: ['e2e/login-capability.spec.ts', 'e2e/self-serve-journey.spec.ts'],
    rows: ["['e2e/self-serve-journey.spec.ts', ['audit']],", "['e2e/login-capability.spec.ts', ['1440']],"],
    neighbors: ['nextjs/app/api/internal/billing/other/route.ts', 'nextjs/components/checkout-intent-notice.test.tsx', 'nextjs/e2e/fixtures/paddle-fixture-2.ts', 'nextjs/lib/billing-catalog.ts', 'nextjs/lib/checkout-policy.tsx', 'nextjs/lib/use-checkout.tsx', 'nextjs/lib/self-service-trial.test.ts', 'nextjs/lib/customer-data-admission.ts', 'nextjs/lib/commercial-state.ts', 'nextjs/lib/processing-workspace-grant.tsx'] },
  { group: 'table-read-intake-ceiling', prefix: '', exportedPaths: TABLE_READ_INTAKE_CEILING_AFFECTED_PATHS, exportedSuites: TABLE_READ_INTAKE_CEILING_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['nextjs/lib/fixtures/table-read/synthetic-no-table.json', 'nextjs/lib/fixtures/table-read/synthetic-read-table-and-formula.json', 'nextjs/lib/fixtures/table-read/synthetic-unreadable-truncated.json', 'nextjs/lib/table-read-contract.test.ts', 'shared/intakeCeiling.ts', 'shared/tableReadContract.ts'],
    suites: ['lib/copy-trust-guard.test.ts', 'lib/intake-ceiling-cross-tree.test.ts', 'lib/pipeline.test.ts', 'lib/plan-limit-fit.test.ts', 'lib/preflight-report.test.ts', 'lib/production-posture.test.ts', 'lib/r2-presign.test.ts', 'lib/table-read-contract.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['shared/capabilityManifest.ts', 'shared/intakeCeiling.test.ts', 'shared/tableReadContract.js', 'nextjs/shared/intakeCeiling.ts', 'nextjs/lib/fixtures/table-read/other.json', 'nextjs/lib/table-read-contract.ts'] },
  { group: 'specimen-strip', prefix: 'nextjs/', exportedPaths: SPECIMEN_STRIP_AFFECTED_PATHS, exportedSuites: SPECIMEN_STRIP_AFFECTED_UNIT_FILES,
    exportedBrowsers: SPECIMEN_STRIP_AFFECTED_BROWSER_FILES,
    paths: ['components/landing-v2/specimen-strip.module.css', 'components/landing-v2/specimen-strip.tsx', 'e2e/fixtures/specimens/fixture-korean.json', 'e2e/fixtures/specimens/fixture-korean.svg', 'e2e/fixtures/specimens/fixture-scan.json', 'e2e/fixtures/specimens/fixture-scan.svg', 'e2e/fixtures/specimens/fixture-table.json', 'e2e/fixtures/specimens/fixture-table.svg', 'e2e/specimen-strip.spec.ts', 'lib/specimen-sources.json', 'lib/specimen-sources.test.ts', 'lib/specimen-sources.ts', 'public/proof-collection/PROVENANCE.md', 'public/proof-collection/specimens/kma-2026-09-climate-p001-720.avif', 'public/proof-collection/specimens/kma-2026-09-climate-p001-960.avif', 'public/proof-collection/specimens/kma-2026-09-climate-p001-960.webp', 'public/proof-collection/specimens/kma-2026-09-climate-p001-page-480.webp', 'public/proof-collection/specimens/kma-2026-09-climate-p001-page-720.avif', 'public/proof-collection/specimens/kma-2026-09-climate-p001-page-960.avif', 'public/proof-collection/specimens/kma-2026-09-climate-p001.pdf', 'public/proof-collection/specimens/kma-2026-09-climate-p001.run.json', 'public/proof-collection/specimens/naca-rm-l50c03-p001-720.avif', 'public/proof-collection/specimens/naca-rm-l50c03-p001-960.avif', 'public/proof-collection/specimens/naca-rm-l50c03-p001-960.webp', 'public/proof-collection/specimens/naca-rm-l50c03-p001-page-480.webp', 'public/proof-collection/specimens/naca-rm-l50c03-p001-page-720.avif', 'public/proof-collection/specimens/naca-rm-l50c03-p001-page-960.avif', 'public/proof-collection/specimens/naca-rm-l50c03-p001.pdf', 'public/proof-collection/specimens/naca-rm-l50c03-p001.run.json', 'public/proof-collection/specimens/nasa-sp-5079-p039-720.avif', 'public/proof-collection/specimens/nasa-sp-5079-p039-960.avif', 'public/proof-collection/specimens/nasa-sp-5079-p039-960.webp', 'public/proof-collection/specimens/nasa-sp-5079-p039-page-480.webp', 'public/proof-collection/specimens/nasa-sp-5079-p039-page-720.avif', 'public/proof-collection/specimens/nasa-sp-5079-p039-page-960.avif', 'public/proof-collection/specimens/nasa-sp-5079-p039.pdf', 'public/proof-collection/specimens/nasa-sp-5079-p039.run.json', 'public/proof-collection/specimens/nasa-sp-5079-p074-720.avif', 'public/proof-collection/specimens/nasa-sp-5079-p074-960.avif', 'public/proof-collection/specimens/nasa-sp-5079-p074-960.webp', 'public/proof-collection/specimens/nasa-sp-5079-p074-page-480.webp', 'public/proof-collection/specimens/nasa-sp-5079-p074-page-720.avif', 'public/proof-collection/specimens/nasa-sp-5079-p074-page-960.avif', 'public/proof-collection/specimens/nasa-sp-5079-p074.pdf', 'public/proof-collection/specimens/nasa-sp-5079-p074.run.json'],
    suites: ['lib/landing-v2-page.test.ts', 'lib/specimen-sources.test.ts'],
    browsers: ['e2e/specimen-strip.spec.ts'],
    rows: ["['e2e/specimen-strip.spec.ts', ['390']],"],
    neighbors: ['nextjs/components/landing-v2/specimen-strip.test.tsx', 'nextjs/e2e/fixtures/specimens/fixture-chart.json', 'nextjs/e2e/fixtures/specimens/fixture-scan.png', 'nextjs/lib/specimen-sources.tsx', 'nextjs/public/landing/v2/specimen-scan.webp', 'nextjs/public/proof-collection/specimens/naca-rm-l50c03-p002.pdf', 'nextjs/public/proof-collection/specimens/other.run.json', 'nextjs/public/proof-collection/specimens/naca-rm-l50c03-p001-page-1200.avif', 'nextjs/public/proof-collection/specimens/naca-rm-l50c03-p001-480.avif', 'nextjs/public/proof-collection/dart-jtc-page-4.pdf', 'nextjs/lib/specimen-sources.v2.json', 'nextjs/public/proof-collection/specimens/PROVENANCE.md'] },
  // G11 remote MCP (codex/p4-remote-mcp-20261019): twelve exact paths, sixteen direct suites, one browser suite in launch-chromium.
  { group: 'remote-mcp', prefix: 'nextjs/', exportedPaths: REMOTE_MCP_AFFECTED_PATHS, exportedSuites: REMOTE_MCP_AFFECTED_UNIT_FILES,
    exportedBrowsers: REMOTE_MCP_AFFECTED_BROWSER_FILES,
    paths: ['app/.well-known/oauth-authorization-server/route.ts', 'app/.well-known/oauth-protected-resource/[[...resource]]/route.ts', 'app/api/mcp/oauth/authorize/route.ts', 'app/api/mcp/oauth/register/route.ts', 'app/api/mcp/oauth/revoke/route.ts', 'app/api/mcp/oauth/token/route.ts', 'app/api/mcp/route.ts', 'app/oauth/authorize/layout.tsx', 'app/oauth/authorize/page.tsx', 'e2e/launch-qa-remote-mcp.spec.ts', 'lib/remote-mcp.test.ts', 'lib/remote-mcp.ts', 'lib/security/route-classification.json'],
    suites: ['lib/brand-copy.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/funnel-events.test.ts', 'lib/mcp-server.test.ts', 'lib/output-escaping.test.ts', 'lib/page-metadata.test.ts', 'lib/production-posture.test.ts', 'lib/production-route-surface.test.ts', 'lib/prohibited-phrases.test.ts', 'lib/remote-mcp.test.ts', 'lib/route-canonical-metadata.test.ts', 'lib/route-classification.test.ts', 'lib/seo-surface.test.ts', 'lib/tenant-isolation-negative.test.ts', 'lib/workspace-tenancy.test.ts'],
    browsers: ['e2e/launch-qa-remote-mcp.spec.ts'],
    rows: ["['e2e/launch-qa-remote-mcp.spec.ts', ['launch-chromium']],"],
    neighbors: ['nextjs/app/api/mcp/other/route.ts', 'nextjs/app/api/mcp/oauth/introspect/route.ts', 'nextjs/app/.well-known/security.txt/route.ts', 'nextjs/app/oauth/callback/page.tsx', 'nextjs/lib/remote-mcp-tools.ts', 'nextjs/lib/security/route-classification.md', 'nextjs/e2e/launch-qa-remote-mcp-2.spec.ts'] },
  // Enablement batch (codex/enablement-20261017): fifty-five exact paths selecting nineteen direct suites and, since the
  // Phase 4 follow-ups (DELTA-REVIEW-2026-10-19 N-3), the four browser suites that read its pages, each with one reviewed row.
  { group: 'enablement-20261017', prefix: 'nextjs/', exportedPaths: ENABLEMENT_AFFECTED_PATHS, exportedSuites: ENABLEMENT_AFFECTED_UNIT_FILES,
    exportedBrowsers: ENABLEMENT_AFFECTED_BROWSER_FILES,
    paths: ['app/api/page.tsx', 'app/changelog/feed.xml/route.ts', 'app/cookbooks/[slug]/opengraph-image.tsx', 'app/cookbooks/opengraph-image.tsx', 'app/cookbooks/page.tsx', 'app/developers/page.tsx', 'app/guide/opengraph-image.tsx', 'app/guide/page.tsx', 'app/ko/guide/opengraph-image.tsx', 'app/ko/guide/page.tsx', 'app/product-polish.css', 'app/resources/page.tsx', 'components/api-try-it.tsx', 'components/changelog-list.tsx', 'components/guide/guide-media.module.css', 'components/guide/guide-media.tsx', 'components/guide/guide-page.tsx', 'components/guide/guide-toc-spy.tsx', 'components/guide/guide.module.css', 'e2e/keyless-try-it.spec.ts', 'lib/changelog.test.ts', 'lib/changelog.ts', 'lib/cookbook-content.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/guide-content.test.ts', 'lib/guide-content.ts', 'lib/keyless-read.test.ts', 'lib/keyless-read.ts', 'lib/keyless-try-it.test.ts', 'lib/resources-hub.test.ts', 'public/guide/guide-1-explore-desktop.en.vtt', 'public/guide/guide-1-explore-desktop.jpg', 'public/guide/guide-1-explore-desktop.ko.vtt', 'public/guide/guide-1-explore-desktop.mp4', 'public/guide/guide-1-explore-phone.en.vtt', 'public/guide/guide-1-explore-phone.jpg', 'public/guide/guide-1-explore-phone.ko.vtt', 'public/guide/guide-1-explore-phone.mp4', 'public/guide/guide-2-mcp-desktop.en.vtt', 'public/guide/guide-2-mcp-desktop.jpg', 'public/guide/guide-2-mcp-desktop.ko.vtt', 'public/guide/guide-2-mcp-desktop.mp4', 'public/guide/guide-2-mcp-phone.en.vtt', 'public/guide/guide-2-mcp-phone.jpg', 'public/guide/guide-2-mcp-phone.ko.vtt', 'public/guide/guide-2-mcp-phone.mp4', 'public/guide/guide-3-api-desktop.en.vtt', 'public/guide/guide-3-api-desktop.jpg', 'public/guide/guide-3-api-desktop.ko.vtt', 'public/guide/guide-3-api-desktop.mp4', 'public/guide/guide-3-api-phone.en.vtt', 'public/guide/guide-3-api-phone.jpg', 'public/guide/guide-3-api-phone.ko.vtt', 'public/guide/guide-3-api-phone.mp4', 'public/guide/manifest.json'],
    suites: ['lib/benchmark-registry.test.ts', 'lib/benchmarks-page.test.ts', 'lib/brand-copy.test.ts', 'lib/brand-tokens.test.ts', 'lib/changelog.test.ts', 'lib/cookbook-content.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/design-tokens.test.ts', 'lib/developer-snippets.test.ts', 'lib/docs-content.test.ts', 'lib/docs-navigation.test.ts', 'lib/guide-content.test.ts', 'lib/keyless-read.test.ts', 'lib/keyless-try-it.test.ts', 'lib/product-claims-sync.test.ts', 'lib/resources-hub.test.ts', 'lib/seo-surface.test.ts', 'lib/site-nav-model.test.ts', 'lib/trust-page-answers.test.ts'],
    browsers: ['e2e/brand-tokens.spec.ts', 'e2e/keyless-try-it.spec.ts', 'e2e/p4-followups.spec.ts', 'e2e/templates.spec.ts'],
    rows: ["['e2e/brand-tokens.spec.ts', ['1440']],", "['e2e/keyless-try-it.spec.ts', ['1440', '390']],", "['e2e/p4-followups.spec.ts', ['1440']],", "['e2e/templates.spec.ts', ['1440']],"],
    neighbors: ['nextjs/app/guide/layout.tsx', 'nextjs/components/guide/guide-media.test.tsx', 'nextjs/lib/changelog.tsx', 'nextjs/lib/keyless-read-v2.ts', 'nextjs/public/guide/guide-4-new-desktop.mp4', 'nextjs/public/guide/README.md', 'nextjs/app/benchmarks/[slug]/page.tsx'] },
  // Phase 4 follow-ups (codex/p4-followups-20261019): four exact paths selecting four direct suites and two browser suites.
  { group: 'p4-followups-20261019', prefix: 'nextjs/', exportedPaths: P4_FOLLOWUPS_AFFECTED_PATHS, exportedSuites: P4_FOLLOWUPS_AFFECTED_UNIT_FILES,
    exportedBrowsers: P4_FOLLOWUPS_AFFECTED_BROWSER_FILES,
    paths: ['e2e/p4-followups.spec.ts', 'lib/developer-snippets.ts', 'lib/rsc-leak-probe.test.ts', 'scripts/launch-qa/rsc-leak-probe.mjs'],
    suites: ['lib/developer-snippets.test.ts', 'lib/docs-content.test.ts', 'lib/keyless-try-it.test.ts', 'lib/rsc-leak-probe.test.ts'],
    browsers: ['e2e/p4-followups.spec.ts', 'e2e/visual-refinement.spec.ts'],
    rows: ["['e2e/p4-followups.spec.ts', ['1440']],", "['e2e/visual-refinement.spec.ts', ['1440', '390', 'reduced-motion']],"],
    neighbors: ['nextjs/e2e/p4-followups-2.spec.ts', 'nextjs/lib/developer-snippets.tsx', 'nextjs/lib/rsc-leak-probe.test.mjs', 'nextjs/scripts/launch-qa/rsc-leak-probe.test.mjs', 'nextjs/scripts/launch-qa/internal-links.mjs', 'nextjs/lib/developer-contracts.ts'] },
  { group: 'launch-qa-release-scripts', prefix: 'nextjs/', exportedPaths: LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_PATHS, exportedSuites: LAUNCH_QA_RELEASE_SCRIPTS_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['lib/launch-qa-script-ratchet.test.ts', 'lib/release-gate-check-script.test.ts', 'scripts/launch-qa/lighthouse-budgets.mjs', 'scripts/release-gate-check.mjs', 'scripts/release-gate-check.test.mjs'],
    suites: ['lib/client-route-weight.test.ts', 'lib/launch-qa-script-ratchet.test.ts', 'lib/release-gate-check-script.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/scripts/launch-qa/internal-links.mjs', 'nextjs/scripts/launch-qa/lighthouse-budgets.test.mjs', 'nextjs/scripts/release-manifest.mjs', 'nextjs/scripts/release-gate-check-2.mjs', 'nextjs/lib/release-gate-check.test.ts'] },
  // D-05 gate release continuity: eleven exact repo-relative paths selecting ten direct suites, no browser suite.
  { group: 'gate-release-continuity', prefix: '', exportedPaths: GATE_RELEASE_CONTINUITY_AFFECTED_PATHS, exportedSuites: GATE_RELEASE_CONTINUITY_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['.gitignore', 'nextjs/lib/hermetic-prebuild.test.ts', 'nextjs/lib/scoped-customer-data-gate-store.test.ts', 'nextjs/lib/scoped-customer-data-gate-store.ts', 'nextjs/next.config.mjs', 'nextjs/scripts/gate-surface-rules.json', 'nextjs/scripts/gate-surface.mjs', 'nextjs/scripts/run-hermetic-vitest.mjs', 'nextjs/scripts/vercel-ignore-build.mjs', 'nextjs/scripts/vercel-ignore-build.test.mjs', 'shared/scopedCustomerDataGate.ts'],
    suites: ['lib/collection-compile-run.test.ts', 'lib/customer-data-admission.test.ts', 'lib/customer-data-authorization.test.ts', 'lib/hermetic-prebuild.test.ts', 'lib/processing-workspace-grant.test.ts', 'lib/release-gate-check-script.test.ts', 'lib/route-classification.test.ts', 'lib/scoped-customer-data-gate-store.test.ts', 'lib/security-headers.test.ts', 'lib/seo-surface.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/next.config.ts', 'nextjs/scripts/gate-surface.test.mjs', 'nextjs/scripts/gate-surface-rules.yaml', 'shared/scopedCustomerDataGate.test.ts', 'shared/customerDataAuthorization.ts', 'nextjs/lib/scoped-customer-data-gate.ts', 'scopedCustomerDataGate.ts', 'nextjs/.gitignore'] },
  // G1-COPY (phase 4, codex/p4-copy-20261019): eleven exact paths (WO-RELEASE-CONTRACT-1 added the forbidden-public-claims suite; Bundle A 2026-12-13 added the pricing plan component, the MCP server card and its suite), twenty direct suites, two browser suites on existing rows.
  { group: 'g1-copy-truth', prefix: 'nextjs/', exportedPaths: G1_COPY_TRUTH_AFFECTED_PATHS, exportedSuites: G1_COPY_TRUTH_AFFECTED_UNIT_FILES,
    exportedBrowsers: G1_COPY_TRUTH_AFFECTED_BROWSER_FILES,
    paths: ['components/pricing-plan-overview.tsx', 'lib/billing-catalog.ts', 'lib/forbidden-public-claims.test.ts', 'lib/g1-copy-truth.test.ts', 'lib/mcp-manifest-alignment.test.ts', 'lib/mcp-server-card.test.ts', 'lib/mcp-server.test.ts', 'lib/mcp-tools.ts', 'lib/operations.ts', 'public/.well-known/mcp/server-card.json', 'public/developer/tavonel-mcp.mjs'],
    suites: ['lib/billing-catalog.test.ts', 'lib/compiler-contract.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/developer-distribution.test.ts', 'lib/docs-content.test.ts', 'lib/forbidden-public-claims.test.ts', 'lib/g1-copy-truth.test.ts', 'lib/guide-content.test.ts', 'lib/legal-terms-consistency.test.ts', 'lib/mcp-manifest-alignment.test.ts', 'lib/mcp-server-card.test.ts', 'lib/mcp-server.test.ts', 'lib/operations.test.ts', 'lib/plan-entitlement.test.ts', 'lib/pricing-plan-overview.test.ts', 'lib/product-claims-sync.test.ts', 'lib/production-posture.test.ts', 'lib/prompt-injection.test.ts', 'lib/synthetic-probe.test.ts', 'lib/tenant-isolation-negative.test.ts'],
    browsers: ['e2e/docs-reading-layout.spec.ts', 'e2e/pricing-plan-overview.spec.ts'],
    rows: ["['e2e/docs-reading-layout.spec.ts', ['1440', '390', 'reduced-motion']],", "['e2e/pricing-plan-overview.spec.ts', ['1440', '390']],"],
    neighbors: ['nextjs/lib/billing-catalog.test.tsx', 'nextjs/lib/operations-v2.ts', 'nextjs/lib/mcp-tools.tsx', 'nextjs/lib/g1-copy-truth.ts', 'nextjs/public/developer/tavonel-mcp-2.mjs', 'nextjs/public/developer/tavonel-cli.mjs'] },
  // Library dedup B1 (codex/w1-b1-20261104): three exact paths, three direct suites, no browser suite.
  { group: 'library-dedup-b1', prefix: 'nextjs/', exportedPaths: LIBRARY_DEDUP_AFFECTED_PATHS, exportedSuites: LIBRARY_DEDUP_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['lib/founder-test-reset-migration.test.ts', 'lib/source-dedup.test.ts', 'lib/source-dedup.ts'],
    suites: ['lib/collection-compile-run.test.ts', 'lib/founder-test-reset-migration.test.ts', 'lib/source-dedup.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/lib/source-dedup.tsx', 'nextjs/lib/source-fingerprint.ts', 'nextjs/lib/library-organize.ts', 'nextjs/lib/source-dedup.test.mjs'] },
  // Packet delivery (codex/packet-delivery-textlayer-20261102): nine exact paths, twelve direct suites, no browser suite.
  { group: 'packet-delivery-20261102', prefix: 'nextjs/', exportedPaths: PACKET_DELIVERY_AFFECTED_PATHS, exportedSuites: PACKET_DELIVERY_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/api/collections/[id]/download/route.ts', 'lib/ai-package-guidance.ts', 'lib/b30-api-mcp-cli-parity.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/export-route-authorization.test.ts', 'lib/package-contents.ts', 'lib/packet-delivery.test.ts', 'public/developer/tavonel-verify-package.mjs', 'scripts/compiled-world/validate.mjs'],
    suites: ['lib/ai-package-guidance.test.ts', 'lib/b30-api-mcp-cli-parity.test.ts', 'lib/brand-copy.test.ts', 'lib/collection-download.test.ts', 'lib/compiler-contract.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/developer-distribution.test.ts', 'lib/export-route-authorization.test.ts', 'lib/journey-acceptance.test.ts', 'lib/mcp-server.test.ts', 'lib/packet-delivery.test.ts', 'lib/remote-mcp.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/app/api/collections/[id]/route.tsx', 'nextjs/lib/ai-package-guidance.tsx', 'nextjs/lib/packet-delivery.ts', 'nextjs/lib/consumer-context/consumer-context.ts', 'nextjs/public/developer/tavonel-verify-export.cjs', 'nextjs/scripts/compiled-world/verify-external-roundtrip.py'] },
  // hard-proof 2026-10-27 C1: the GDP.pdf runs list, its reserved v3 path and the two browser suites that read the page.
  { group: 'gdp-pdf-runs', prefix: 'nextjs/', exportedPaths: GDP_PDF_RUNS_AFFECTED_PATHS, exportedSuites: GDP_PDF_RUNS_AFFECTED_UNIT_FILES,
    exportedBrowsers: GDP_PDF_RUNS_AFFECTED_BROWSER_FILES,
    paths: ['content/benchmarks/gdp-pdf-v3.json', 'lib/gdp-pdf-page-data.test.ts', 'lib/gdp-pdf-page-data.ts'],
    suites: ['lib/gdp-pdf-page-data.test.ts', 'lib/marketing-story.test.ts'],
    browsers: ['e2e/benchmarks.spec.ts', 'e2e/marketing-story.spec.ts'],
    rows: ["['e2e/benchmarks.spec.ts', ['1440']],", "['e2e/marketing-story.spec.ts', ['1440', '390', 'reduced-motion']],"],
    neighbors: ['nextjs/content/benchmarks/gdp-pdf.json', 'nextjs/content/benchmarks/gdp-pdf-v4.json', 'nextjs/lib/gdp-pdf-page-data.tsx', 'nextjs/lib/gdp-pdf-eval.ts', 'content/benchmarks/gdp-pdf-v3.json'] },
  // hard-proof 2026-10-27 C3: the Compiler 1 release record, read by the changelog list, the GDP.pdf receipt row and the copy guard.
  { group: 'compiler-release', prefix: 'nextjs/', exportedPaths: COMPILER_RELEASE_AFFECTED_PATHS, exportedSuites: COMPILER_RELEASE_AFFECTED_UNIT_FILES,
    exportedBrowsers: COMPILER_RELEASE_AFFECTED_BROWSER_FILES,
    paths: ['lib/compiler-release.ts', 'public/proof-collection/compiler-releases/core-v2-health-2026-10-27T09-28-53Z.json'],
    suites: ['lib/brand-copy.test.ts', 'lib/changelog.test.ts', 'lib/gdp-pdf-page-data.test.ts'],
    browsers: ['e2e/benchmarks.spec.ts', 'e2e/templates.spec.ts'],
    rows: ["['e2e/benchmarks.spec.ts', ['1440']],", "['e2e/templates.spec.ts', ['1440']],"],
    neighbors: ['nextjs/lib/compiler-release.test.ts', 'nextjs/lib/compiler-releases.ts', 'nextjs/lib/compiler-release.tsx', 'lib/compiler-release.ts', 'nextjs/public/proof-collection/compiler-releases/other.json'] },
  // site-polish-20261109: the /benchmarks charts, the Explore change act and the two trust-link components.
  { group: 'site-polish-20261109', prefix: 'nextjs/', exportedPaths: SITE_POLISH_AFFECTED_PATHS, exportedSuites: SITE_POLISH_AFFECTED_UNIT_FILES,
    exportedBrowsers: SITE_POLISH_AFFECTED_BROWSER_FILES,
    paths: ['components/benchmarks/arena-charts.module.css', 'components/benchmarks/arena-charts.tsx', 'components/explore/change-act.tsx', 'components/file-or-route-link.tsx', 'components/trust-disclosures.tsx', 'components/trust-provisions.tsx', 'lib/file-or-route-link.test.ts'],
    suites: ['lib/benchmarks-page.test.ts', 'lib/explore-story.test.ts', 'lib/file-or-route-link.test.ts', 'lib/public-trust-contract.test.ts', 'lib/trust-provisions.test.ts'],
    browsers: ['e2e/benchmarks.spec.ts', 'e2e/explore.spec.ts', 'e2e/templates.spec.ts'],
    rows: ["['e2e/benchmarks.spec.ts', ['1440']],", "['e2e/explore.spec.ts', ['1440']],", "['e2e/templates.spec.ts', ['1440']],"],
    neighbors: ['nextjs/components/benchmarks/arena-chart.tsx', 'nextjs/components/explore/change-act.module.css', 'nextjs/components/trust-disclosure.tsx', 'components/trust-provisions.tsx'] },
  // legal-semicolons-status-20261109: one exact path, no direct suite, one browser suite with its 1440 row.
  { group: 'legal-semicolons-status-20261109', prefix: 'nextjs/', exportedPaths: LEGAL_SEMICOLONS_STATUS_AFFECTED_PATHS, exportedSuites: [],
    exportedBrowsers: LEGAL_SEMICOLONS_STATUS_AFFECTED_BROWSER_FILES,
    paths: ['e2e/operations.spec.ts'],
    suites: [],
    browsers: ['e2e/operations.spec.ts'],
    rows: ["['e2e/operations.spec.ts', ['1440']],"],
    neighbors: ['nextjs/e2e/operations-p0.spec.ts', 'nextjs/e2e/operation.spec.ts', 'nextjs/e2e/operations.spec.tsx', 'e2e/operations.spec.ts'] },
  // overlap-audit-20261110: two exact paths, no direct suite, one browser suite with its audit row.
  { group: 'overlap-audit-20261110', prefix: 'nextjs/', exportedPaths: OVERLAP_AUDIT_AFFECTED_PATHS, exportedSuites: [],
    exportedBrowsers: OVERLAP_AUDIT_AFFECTED_BROWSER_FILES,
    paths: ['e2e/overlap-audit.spec.ts', 'e2e/support/overlap.ts'],
    suites: [],
    browsers: ['e2e/overlap-audit.spec.ts'],
    rows: ["['e2e/overlap-audit.spec.ts', ['audit']],"],
    neighbors: ['nextjs/e2e/overlap-audit-2.spec.ts', 'nextjs/e2e/support/overlap.tsx', 'nextjs/e2e/support/overlaps.ts', 'e2e/overlap-audit.spec.ts'] },
  // B35 alert delivery (codex/ops-alert-delivery-20261102): four exact paths, eight direct suites, no browser suite.
  { group: 'operational-sli-alert-delivery', prefix: 'nextjs/', exportedPaths: OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_PATHS, exportedSuites: OPERATIONAL_SLI_ALERT_DELIVERY_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/api/internal/sli-alerts/route.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-alert-store.test.ts', 'lib/operational-sli-alert-store.ts'],
    suites: ['lib/api-error-codes.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-alert-store.test.ts', 'lib/operations-p0.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/lib/operational-sli.ts', 'nextjs/lib/operational-sli-alert-store.tsx', 'nextjs/app/api/internal/sli-alerts/replay/route.ts', 'nextjs/lib/operational-sli-alert-delivery.ts', 'lib/operational-sli-alert-store.ts'] },
  // Home film re-record on design C (W2, 2026-11-05).
  { group: 'film-rerecord-20261105', prefix: 'nextjs/', exportedPaths: HOME_FILM_RERECORD_AFFECTED_PATHS, exportedSuites: HOME_FILM_RERECORD_AFFECTED_UNIT_FILES,
    exportedBrowsers: HOME_FILM_RERECORD_AFFECTED_BROWSER_FILES,
    paths: ['public/film/hero-r2-c1-hq-1440.mp4', 'public/film/hero-r2-c1-hq.mp4', 'public/film/hero-r2-c1.mp4', 'public/film/hero-r2-c2.mp4', 'public/film/hero-r2-c3.mp4', 'public/film/hero-r2-c4.mp4', 'public/film/hero-r3-c1-hq-1440.mp4', 'public/film/hero-r3-c1-hq.mp4', 'public/film/hero-r3-c1.mp4', 'public/film/hero-r3-c2-hq.mp4', 'public/film/hero-r3-c2.mp4', 'public/film/hero-r3-c3-hq.mp4', 'public/film/hero-r3-c3.mp4', 'public/film/hero-r3-c4-hq.mp4', 'public/film/hero-r3-c4.mp4', 'public/film/poster-r2-c1-t13.60-2x.avif', 'public/film/poster-r2-c1-t13.60-2x.webp', 'public/film/poster-r2-c1-t13.60-pane1-684x855.avif', 'public/film/poster-r2-c1-t13.60-pane1-684x855.webp', 'public/film/poster-r2-c1-t13.60.avif', 'public/film/poster-r2-c1-t13.60.webp', 'public/film/poster-r2-c2-t4.40-2x.avif', 'public/film/poster-r2-c2-t4.40-2x.webp', 'public/film/poster-r2-c2-t4.40.avif', 'public/film/poster-r2-c2-t4.40.webp', 'public/film/poster-r2-c3-t17.96-2x.avif', 'public/film/poster-r2-c3-t17.96-2x.webp', 'public/film/poster-r2-c3-t17.96.avif', 'public/film/poster-r2-c3-t17.96.webp', 'public/film/poster-r2-c4-t6.80-2x.avif', 'public/film/poster-r2-c4-t6.80-2x.webp', 'public/film/poster-r2-c4-t6.80.avif', 'public/film/poster-r2-c4-t6.80.webp', 'public/film/poster-r3-c1-t10.40-2x.avif', 'public/film/poster-r3-c1-t10.40-2x.webp', 'public/film/poster-r3-c1-t10.40-pane1-848x1060.avif', 'public/film/poster-r3-c1-t10.40-pane1-848x1060.webp', 'public/film/poster-r3-c1-t10.40.avif', 'public/film/poster-r3-c1-t10.40.webp', 'public/film/poster-r3-c2-t17.96-2x.avif', 'public/film/poster-r3-c2-t17.96-2x.webp', 'public/film/poster-r3-c2-t17.96.avif', 'public/film/poster-r3-c2-t17.96.webp', 'public/film/poster-r3-c3-t17.96-2x.avif', 'public/film/poster-r3-c3-t17.96-2x.webp', 'public/film/poster-r3-c3-t17.96.avif', 'public/film/poster-r3-c3-t17.96.webp', 'public/film/poster-r3-c4-t8.80-2x.avif', 'public/film/poster-r3-c4-t8.80-2x.webp', 'public/film/poster-r3-c4-t8.80.avif', 'public/film/poster-r3-c4-t8.80.webp', 'scripts/film/encode-fallback.sh', 'scripts/film/fixture.mjs', 'scripts/film/frame-strings.mjs', 'scripts/film/posters.mjs', 'scripts/film/record.mjs', 'scripts/film/scan.mjs', 'scripts/film/stages.mjs', 'scripts/guide/GUIDE-SCRIPTS.json', 'scripts/guide/capture-terminal.mjs', 'scripts/guide/encode-guides.mjs', 'scripts/guide/record-guide.mjs', 'scripts/guide/terminal-replay.mjs', 'scripts/guide/terminal/api.json', 'scripts/guide/terminal/mcp.json', 'scripts/measure-film-start.mjs'],
    suites: ['components/compile-stage-player.mobile-view.test.tsx', 'lib/landing-v2-page.test.ts', 'lib/one-path-contract.test.ts'],
    // e2e/hero-four-stage-restoration.spec.ts was deleted by the retire commit 2be02934; its row and selection went with it.
    browsers: ['e2e/hero-home-responsive.spec.ts', 'e2e/landing-hero-film-loading.spec.ts'],
    rows: ["['e2e/hero-home-responsive.spec.ts', ['1440']],", "['e2e/landing-hero-film-loading.spec.ts', ['390']],"],
    neighbors: ['nextjs/public/film/hero-r2-c5.mp4', 'nextjs/public/film/hero-r2-c1-hq-720.mp4', 'nextjs/public/film/poster-r2-c1-t13.60-3x.avif', 'nextjs/public/film/poster-r2-c5-t1.00.avif', 'nextjs/public/film/compile-cut-5.mp4', 'nextjs/scripts/measure-film-end.mjs', 'nextjs/scripts/film/record-2.mjs', 'nextjs/scripts/film/scan.sh'] },
  // W1-L7 visuals lane (PR #191), placed in PR #194: exact paths, four direct suites, three browser suites.
  { group: 'visuals', prefix: 'nextjs/', exportedPaths: VISUALS_AFFECTED_PATHS, exportedSuites: VISUALS_AFFECTED_UNIT_FILES,
    exportedBrowsers: VISUALS_AFFECTED_BROWSER_FILES,
    paths: ['app/dev/visuals/page.tsx', 'app/dev/visuals/visuals-preview.tsx', 'components/visuals/compile-pipeline-diagram.tsx', 'components/visuals/diagram-frame.tsx', 'components/visuals/fail-closed-gate-diagram.tsx', 'components/visuals/provenance-chain-diagram.tsx', 'components/visuals/temporal-lineage-diagram.tsx', 'components/visuals/visuals.module.css', 'lib/visuals-diagrams.test.ts', 'public/visuals/MANIFEST.json', 'public/visuals/change-center-1440.webp', 'public/visuals/change-center-390.webp', 'public/visuals/compile-timeline-1440.webp', 'public/visuals/compile-timeline-390.webp', 'public/visuals/evidence-inspector-1440.webp', 'public/visuals/evidence-inspector-390.webp', 'public/visuals/sources-board-1440.webp', 'public/visuals/sources-board-390.webp', 'public/visuals/use-with-ai-1440.webp', 'public/visuals/use-with-ai-390.webp', 'scripts/visuals/capture-visuals.mjs'],
    suites: ['lib/landing-v2-page.test.ts', 'lib/page-metadata.test.ts', 'lib/visuals-diagrams.test.ts', 'lib/workspace-onboarding.test.ts'],
    browsers: ['e2e/landing-v2.spec.ts', 'e2e/marketing-story.spec.ts', 'e2e/mobile-landing.spec.ts'],
    rows: ["['e2e/marketing-story.spec.ts', ['1440', '390', 'reduced-motion']],", "['e2e/mobile-landing.spec.ts', ['360', '390', '768']],", "['e2e/landing-v2.spec.ts', ['1440', '390', '360', 'reduced-motion']],"],
    neighbors: ['nextjs/app/dev/visuals/layout.tsx', 'nextjs/app/dev/compile-stage/page.tsx', 'nextjs/components/visuals/index.ts', 'nextjs/components/visuals/visuals.test.tsx', 'nextjs/lib/visuals.ts', 'nextjs/public/visuals/MANIFEST.txt', 'nextjs/public/visuals/sources-board-1280.webp', 'nextjs/public/visuals/sources-board-1440.png', 'nextjs/scripts/visuals/capture-visuals.test.mjs'] },
  // W1 trial AI access + operations alert producers (codex/w1-a2-20261104): 10 exact paths, 17 direct suites, no browser suite.
  { group: 'w1-trial-ops', prefix: 'nextjs/', exportedPaths: W1_TRIAL_OPS_AFFECTED_PATHS, exportedSuites: W1_TRIAL_OPS_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/api/developer/keys/[id]/route.ts', 'app/api/internal/billing/settle/route.ts', 'lib/developer-auth.test.ts', 'lib/operations-alert-triggers.test.ts', 'lib/operations-alert-triggers.ts', 'lib/operations-e2e-timing.test.ts', 'lib/operations-e2e-timing.ts', 'lib/settle-route.test.ts', 'lib/trial-ai-access.test.ts', 'lib/trial-ai-access.ts'],
    suites: ['lib/api-error-codes.test.ts', 'lib/compile-job-worker.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/developer-auth.test.ts', 'lib/founder-test-reset-migration.test.ts', 'lib/funnel-events.test.ts', 'lib/openapi-handler-contract.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operations-alert-triggers.test.ts', 'lib/operations-e2e-timing.test.ts', 'lib/operations-p0.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/remote-mcp.test.ts', 'lib/route-classification.test.ts', 'lib/settle-route.test.ts', 'lib/trial-ai-access.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/lib/trial-ai-access.tsx', 'nextjs/lib/operations-alert-trigger.ts', 'nextjs/lib/operations-e2e-timing.json', 'nextjs/app/api/developer/keys/[id]/revoke/route.ts', 'lib/trial-ai-access.ts'] },
  // Global exposure (GX-01..GX-04, 2026-11-09): fifteen exact paths, ten direct suites, evidence-first on its existing row.
  { group: 'global-exposure', prefix: 'nextjs/', exportedPaths: GLOBAL_EXPOSURE_AFFECTED_PATHS, exportedSuites: GLOBAL_EXPOSURE_AFFECTED_UNIT_FILES,
    exportedBrowsers: GLOBAL_EXPOSURE_AFFECTED_BROWSER_FILES,
    paths: ['app/evaluation/page.tsx', 'app/pricing/page.tsx', 'app/robots.ts', 'e2e/evaluation-acceptance.spec.ts', 'e2e/masterplan-workbench.spec.ts', 'e2e/ux06-contact-recovery.spec.ts', 'lib/indexnow.test.ts', 'lib/landing-v2-outcome-ia.test.ts', 'lib/page-metadata.test.ts', 'lib/page-seo.ts', 'lib/seo-title-lengths.test.ts', 'lib/sitemap-dates.ts', 'public/7a0ff86c91c02b35a358cdf2761b2512.txt', 'scripts/generate-sitemap-dates.mjs', 'scripts/indexnow-ping.mjs'],
    suites: ['components/evaluation-page.test.tsx', 'lib/indexnow.test.ts', 'lib/landing-v2-outcome-ia.test.ts', 'lib/page-metadata.test.ts', 'lib/page-seo.test.ts', 'lib/pricing-plan-overview.test.ts', 'lib/product-claims-sync.test.ts', 'lib/route-canonical-metadata.test.ts', 'lib/seo-surface.test.ts', 'lib/seo-title-lengths.test.ts'],
    browsers: ['e2e/evidence-first.spec.ts'],
    rows: ["['e2e/evidence-first.spec.ts', ['1440', '390', 'reduced-motion']],"],
    neighbors: ['nextjs/app/robots.tsx', 'nextjs/app/pricing/layout.tsx', 'nextjs/app/evaluation/page.ts', 'nextjs/lib/indexnow.ts', 'nextjs/lib/seo-title-lengths.ts', 'nextjs/scripts/indexnow-ping.test.mjs', 'nextjs/public/0000000000000000000000000000000.txt', 'nextjs/e2e/evaluation-acceptance-2.spec.ts', 'scripts/indexnow-ping.mjs'] },
  // Phase 4 consent-poster lane (P2-34 analytics notice, D-11 poster re-cut).
  { group: 'consent-poster', prefix: 'nextjs/', exportedPaths: CONSENT_POSTER_AFFECTED_PATHS, exportedSuites: CONSENT_POSTER_AFFECTED_UNIT_FILES,
    exportedBrowsers: CONSENT_POSTER_AFFECTED_BROWSER_FILES,
    paths: ['app/privacy/page.tsx', 'app/subprocessors/page.tsx', 'lib/legal-terms-consistency.test.ts', 'lib/operations.ts', 'public/film/poster-1-t8.16-2x.avif', 'public/film/poster-1-t8.16-2x.webp', 'public/film/poster-1-t8.16.avif', 'public/film/poster-1-t8.16.webp', 'public/film/poster-2-t9.28-2x.avif', 'public/film/poster-2-t9.28-2x.webp', 'public/film/poster-2-t9.28.avif', 'public/film/poster-2-t9.28.webp', 'public/film/poster-3-t17.96-2x.avif', 'public/film/poster-3-t17.96.avif', 'public/film/poster-4-t17.96-2x.avif', 'public/film/poster-4-t17.96.avif'],
    suites: ['lib/legal-terms-consistency.test.ts', 'lib/one-path-contract.test.ts', 'lib/operations.test.ts', 'lib/production-posture.test.ts', 'lib/trust-page-answers.test.ts'],
    browsers: ['e2e/landing-hero-film-loading.spec.ts', 'e2e/templates.spec.ts'],
    rows: ["['e2e/landing-hero-film-loading.spec.ts', ['390']],", "['e2e/templates.spec.ts', ['1440']],"],
    neighbors: ['nextjs/app/privacy/opengraph-image.tsx', 'nextjs/app/subprocessors/layout.tsx', 'nextjs/lib/operations.test.ts', 'nextjs/lib/operations-copy.ts', 'nextjs/public/film/poster-1-t8.16-3x.avif', 'nextjs/public/film/poster-5-t1.00.avif', 'nextjs/public/film/compile-cut.mp4'] },
  // trial-to-paid-20261109: seven exact paths, twenty-seven direct suites, the one browser suite it edits.
  { group: 'trial-to-paid-20261109', prefix: 'nextjs/', exportedPaths: TRIAL_TO_PAID_AFFECTED_PATHS, exportedSuites: TRIAL_TO_PAID_AFFECTED_UNIT_FILES,
    exportedBrowsers: TRIAL_TO_PAID_AFFECTED_BROWSER_FILES,
    paths: ['app/api/collections/[id]/promote/route.ts', 'components/processing-consent-panel.module.css', 'lib/activation-cohorts.ts', 'lib/cookbook-content.ts', 'lib/keyword-map.ts', 'e2e/billing-lifecycle.spec.ts', 'app/api/collections/[id]/search/route.ts'],
    suites: ['lib/activation-cohorts.test.ts', 'lib/activation-rate-limit.test.ts', 'lib/brand-copy.test.ts', 'lib/client-route-weight.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/cookbook-content.test.ts', 'lib/docs-content.test.ts', 'lib/docs-navigation.test.ts', 'lib/funnel-events.test.ts', 'lib/keyword-map.test.ts', 'lib/marketing-analytics.test.ts', 'lib/model-attempt-receipt.test.ts', 'lib/openapi-response-shape.switch-off.test.ts', 'lib/openapi-response-shape.test.ts', 'lib/processing-consent-panel.test.ts', 'lib/product-claims-sync.test.ts', 'lib/public-copy-purge.test.ts', 'lib/recipe-intent.test.ts', 'lib/remote-mcp.test.ts', 'lib/resources-hub.test.ts', 'lib/retrieval-compile-wiring.test.ts', 'lib/retrieval-search-authorization.test.ts', 'lib/seo-surface.test.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/trial-ai-access.test.ts', 'lib/world-activation-plan-gate.test.ts', 'lib/world-promotion-current-source.test.ts'],
    browsers: ['e2e/billing-lifecycle.spec.ts'],
    rows: ["['e2e/billing-lifecycle.spec.ts', ['audit', 'audit-768', 'audit-1280']],"],
    neighbors: ['nextjs/app/api/collections/[id]/promote/route.tsx', 'nextjs/components/processing-consent-panel.module.scss', 'nextjs/lib/activation-cohort.ts', 'nextjs/lib/cookbook-contents.ts', 'lib/keyword-map.ts', 'nextjs/e2e/billing-lifecycle.spec.tsx', 'nextjs/app/api/collections/[id]/search/route.tsx'] },
  // hero-compile-tabs-20261110: twenty-nine exact paths, five direct suites, four browser suites with their reviewed rows.
  { group: 'hero-compile-tabs-20261110', prefix: 'nextjs/', exportedPaths: HERO_COMPILE_TABS_AFFECTED_PATHS, exportedSuites: HERO_COMPILE_TABS_AFFECTED_UNIT_FILES,
    exportedBrowsers: HERO_COMPILE_TABS_AFFECTED_BROWSER_FILES,
    paths: ['components/landing-v2/hero-compile-tabs.module.css', 'components/landing-v2/hero-compile-tabs.tsx', 'components/opening-film-2.tsx', 'components/opening-film-3.tsx', 'components/opening-film-4.tsx', 'components/opening-film.tsx', 'lib/film-tone.ts', 'public/film/hero-tab-1-2x.avif', 'public/film/hero-tab-1-2x.webp', 'public/film/hero-tab-1.avif', 'public/film/hero-tab-1.mp4', 'public/film/hero-tab-1.webp', 'public/film/hero-tab-2-2x.avif', 'public/film/hero-tab-2-2x.webp', 'public/film/hero-tab-2.avif', 'public/film/hero-tab-2.mp4', 'public/film/hero-tab-2.webp', 'public/film/hero-tab-3-2x.avif', 'public/film/hero-tab-3-2x.webp', 'public/film/hero-tab-3.avif', 'public/film/hero-tab-3.mp4', 'public/film/hero-tab-3.webp', 'public/film/hero-tab-4-2x.avif', 'public/film/hero-tab-4-2x.webp', 'public/film/hero-tab-4.avif', 'public/film/hero-tab-4.mp4', 'public/film/hero-tab-4.webp', 'scripts/film/capture-film-2-tone.mjs', 'scripts/film/hero-tabs.mjs'],
    suites: ['components/compile-stage-player.mobile-view.test.tsx', 'lib/brand-copy.test.ts', 'lib/landing-v2-page.test.ts', 'lib/one-path-contract.test.ts', 'lib/opening-film.test.ts'],
    // e2e/hero-four-stage-restoration.spec.ts was deleted by the retire commit 2be02934; its row and selection went with it.
    browsers: ['e2e/hero-home-responsive.spec.ts', 'e2e/landing-hero-film-loading.spec.ts', 'e2e/landing-v2.spec.ts'],
    rows: ["['e2e/hero-home-responsive.spec.ts', ['1440']],", "['e2e/landing-hero-film-loading.spec.ts', ['390']],", "['e2e/landing-v2.spec.ts', ['1440', '390', '360', 'reduced-motion']],"],
    neighbors: ['nextjs/components/landing-v2/hero-compile-tabs.module.scss', 'nextjs/components/landing-v2/hero-compile-tabs.test.tsx', 'nextjs/components/opening-film-5.tsx', 'nextjs/lib/film-tone.test.ts', 'nextjs/public/film/hero-tab-5.mp4', 'nextjs/public/film/hero-tab-1-3x.webp', 'nextjs/scripts/film/hero-tabs-2.mjs', 'lib/film-tone.ts'] },
  // connectors-developer-20261110: four exact paths, nine direct suites, the one browser suite it edits.
  { group: 'connectors-developer-20261110', prefix: 'nextjs/', exportedPaths: CONNECTORS_DEVELOPER_AFFECTED_PATHS, exportedSuites: CONNECTORS_DEVELOPER_AFFECTED_UNIT_FILES,
    exportedBrowsers: CONNECTORS_DEVELOPER_AFFECTED_BROWSER_FILES,
    paths: ['app/api/connections/route.ts', 'app/api/v1/oauth-connectors/authorize/route.ts', 'components/connections-panel.tsx', 'e2e/connection-sync-status.spec.ts'],
    suites: ['lib/billing-product-access.test.ts', 'lib/connection-sync-lag.test.ts', 'lib/connector-contract.test.ts', 'lib/connector-oauth-route.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/plan-entitlement.test.ts', 'lib/product-claims-sync.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts'],
    browsers: ['e2e/connection-sync-status.spec.ts'],
    rows: ["['e2e/connection-sync-status.spec.ts', ['1440', '390']],"],
    neighbors: ['nextjs/app/api/connections/[id]/page.tsx', 'nextjs/app/api/connections/route.tsx', 'nextjs/app/api/v1/oauth-connectors/authorize/page.tsx', 'nextjs/components/connections-panel.module.css', 'nextjs/e2e/connection-sync-status-2.spec.ts', 'components/connections-panel.tsx'] },
  // world-read-cap-20261110: 10 exact paths, 14 direct suites, no browser suite.
  { group: 'world-read-cap-20261110', prefix: 'nextjs/', exportedPaths: WORLD_READ_CAP_AFFECTED_PATHS, exportedSuites: WORLD_READ_CAP_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/api/collections/[id]/route.ts', 'app/api/v1/world/[id]/[lens]/route.ts', 'app/api/v1/world/[id]/route.ts', 'lib/active-world-source-access.ts', 'lib/collection-storage.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/world-read-model.ts', 'lib/world-rollback-source-access.ts', 'public/developer/tavonel-verify-export.mjs', 'scripts/verify-signed-export.mjs'],
    suites: ['lib/api-error-codes.test.ts', 'lib/ask-route-limits.test.ts', 'lib/collection-download.test.ts', 'lib/collection-storage.test.ts', 'lib/compiler-contract.test.ts', 'lib/developer-distribution.test.ts', 'lib/export-route-authorization.test.ts', 'lib/grounded-ask.test.ts', 'lib/openapi-completeness.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/synthetic-customer-journey.test.ts', 'lib/world-read-model.test.ts', 'lib/world-rollback-source-access.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/app/api/collections/[id]/page.tsx', 'nextjs/app/api/v1/world/[id]/[lens]/page.tsx', 'nextjs/lib/collection-storage.test.ts', 'nextjs/public/developer/tavonel-verify-export.test.mjs', 'nextjs/scripts/verify-signed-export.test.mjs', 'lib/world-read-model.ts'] },
  // source-origin-unproven-20261111: 3 exact paths, 12 direct suites, no browser suite.
  { group: 'source-origin-unproven-20261111', prefix: 'nextjs/', exportedPaths: SOURCE_ORIGIN_UNPROVEN_AFFECTED_PATHS, exportedSuites: SOURCE_ORIGIN_UNPROVEN_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['lib/consumer-context-api.ts', 'lib/customer-source-scope.test.ts', 'lib/customer-source-scope.ts'],
    suites: ['lib/api-error-codes.test.ts', 'lib/collection-compile-run.test.ts', 'lib/consumer-context/consumer-context-parity.test.ts', 'lib/corpus-batching.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/customer-source-scope.test.ts', 'lib/derived-data-admission.test.ts', 'lib/durable-compile-orchestration.test.ts', 'lib/production-route-surface.test.ts', 'lib/retrieval-pipeline.test.ts', 'lib/route-classification.test.ts', 'lib/scoped-admission-boundaries.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/app/api/compile-jobs/[jobId]/route.tsx', 'nextjs/lib/customer-source-scope.tsx', 'nextjs/lib/derived-data-admission-v2.ts', 'nextjs/lib/retrieval-pipeline.tsx', 'nextjs/lib/consumer-context-api.test.tsx', 'lib/customer-source-scope.ts'] },
  // revoke-not-plan-gated-20261110: three exact paths, six direct suites, no browser suite.
  { group: 'revoke-not-plan-gated-20261110', prefix: 'nextjs/', exportedPaths: REVOKE_NOT_PLAN_GATED_AFFECTED_PATHS, exportedSuites: REVOKE_NOT_PLAN_GATED_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/api/connections/[id]/route.ts', 'app/api/v1/oauth-connectors/connections/[id]/route.ts', 'lib/connection-revoke-not-plan-gated.test.ts'],
    suites: ['lib/connection-revoke-not-plan-gated.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/developer-auth.test.ts', 'lib/google-drive-viewer-link-off.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/app/api/connections/[id]/revoke/route.ts', 'nextjs/app/api/v1/oauth-connectors/connections/[id]/page.tsx', 'nextjs/lib/connection-revoke-not-plan-gated.ts', 'nextjs/lib/connection-revoke.test.ts', 'app/api/connections/[id]/route.ts'] },
  // trust-copy-20261110: two exact paths, two direct suites, no browser suite.
  { group: 'trust-copy-20261110', prefix: 'nextjs/', exportedPaths: TRUST_COPY_AFFECTED_PATHS, exportedSuites: TRUST_COPY_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['lib/explore-frame.test.ts', 'lib/public-package-proof.test.ts'],
    suites: ['lib/public-package-proof.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/lib/explore-frame.test.tsx', 'nextjs/lib/public-package-proof.ts', 'lib/explore-frame.test.ts'] },
  // sli-alert-noise-20261109: three exact paths, ten direct suites, no browser suite.
  { group: 'sli-alert-noise-20261109', prefix: 'nextjs/', exportedPaths: SLI_ALERT_NOISE_AFFECTED_PATHS, exportedSuites: SLI_ALERT_NOISE_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/api/internal/sli/route.ts', 'lib/synthetic-probe-store.test.ts', 'lib/synthetic-probe-store.ts'],
    suites: ['lib/api-error-codes.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-read-route.test.ts', 'lib/operational-sli.test.ts', 'lib/output-escaping.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/synthetic-probe-store.test.ts', 'lib/synthetic-probe.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/app/api/internal/sli/page.tsx', 'nextjs/lib/synthetic-probe-store.tsx', 'lib/synthetic-probe-store.ts'] },
  // pricing-one-step-buy-20261110: sixteen exact paths, fifteen direct suites, no browser suite.
  { group: 'pricing-one-step-buy-20261110', prefix: 'nextjs/', exportedPaths: ONE_STEP_BUY_AFFECTED_PATHS, exportedSuites: ONE_STEP_BUY_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/api/billing/refund-request/route.ts', 'app/api/contact/route.ts', 'components/billing-refund.tsx', 'components/contact-form.tsx', 'components/pipeline-board.tsx', 'lib/billing-refund-request.test.ts', 'lib/billing-store.ts', 'lib/category-guide.test.ts', 'lib/checkout-policy.test.ts', 'lib/checkout-policy.ts', 'lib/contact-route.test.ts', 'lib/paddle-browser.ts', 'lib/plan-feature-matrix.test.ts', 'lib/refund-eligibility.test.ts', 'lib/refund-eligibility.ts', 'lib/workspace-tenancy.test.ts'],
    suites: ['lib/api-error-codes.test.ts', 'lib/billing-reconciliation.test.ts', 'lib/billing-refund-request.test.ts', 'lib/category-guide.test.ts', 'lib/checkout-customer-data-gate.test.ts', 'lib/checkout-policy.test.ts', 'lib/contact-route.test.ts', 'lib/csrf-shape-matrix.test.ts', 'lib/output-escaping.test.ts', 'lib/plan-feature-matrix.test.ts', 'lib/production-route-surface.test.ts', 'lib/refund-eligibility.test.ts', 'lib/route-classification.test.ts', 'lib/use-checkout.test.ts', 'lib/workspace-tenancy.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/app/api/billing/refund-request/route.tsx', 'nextjs/components/billing-refund.ts', 'nextjs/lib/checkout-policies.ts', 'nextjs/lib/paddle-browser.tsx', 'nextjs/lib/refund-eligibility.tsx', 'lib/refund-eligibility.ts'] },
  // legal-semicolons-20261109: five exact paths, ten direct suites, no browser suite.
  // ops-backlog-sli-20261110: two exact paths, three direct suites, no browser suite.
  { group: 'ops-backlog-sli-20261110', prefix: 'nextjs/', exportedPaths: OPS_BACKLOG_SLI_AFFECTED_PATHS, exportedSuites: OPS_BACKLOG_SLI_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['lib/operational-sli.test.ts', 'lib/operational-sli.ts'],
    suites: ['lib/operational-sli-alert-route.test.ts', 'lib/operational-sli-read-route.test.ts', 'lib/operational-sli.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/lib/operational-sli-store.ts', 'nextjs/lib/operational-sli.tsx', 'nextjs/lib/operational-job-liveness.ts', 'lib/operational-sli.ts'] },
  { group: 'legal-semicolons-20261109', prefix: 'nextjs/', exportedPaths: LEGAL_SEMICOLONS_AFFECTED_PATHS, exportedSuites: LEGAL_SEMICOLONS_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['app/refunds/page.tsx', 'components/processing-consent-panel.tsx', 'content/trust/provisions.ts', 'lib/status-probe.test.ts', 'lib/status-probe.ts', 'public/policy/TAVONEL_DPA_v1_2026-09-11.md', 'public/policy/TAVONEL_DPA_v2_2026-09-23.md'],
    suites: ['lib/brand-copy.test.ts', 'lib/copy-trust-guard.test.ts', 'lib/forbidden-public-claims.test.ts', 'lib/guide-content.test.ts', 'lib/legal-terms-consistency.test.ts', 'lib/processing-consent-panel.test.ts', 'lib/product-claims-sync.test.ts', 'lib/production-hardening.test.ts', 'lib/seo-surface.test.ts', 'lib/status-probe.test.ts', 'lib/trust-page-answers.test.ts', 'lib/trust-provisions.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/app/refunds/page.ts', 'nextjs/components/processing-consent-panel.css', 'nextjs/content/trust/provisions.json', 'nextjs/lib/status-probe-store.ts', 'lib/status-probe.ts'] },
  // processing-ga-20261109 (ADR 0008): one exact path, two direct suites, no browser suite.
  { group: 'processing-ga-20261109', prefix: 'nextjs/', exportedPaths: PROCESSING_GA_AFFECTED_PATHS, exportedSuites: PROCESSING_GA_AFFECTED_UNIT_FILES,
    exportedBrowsers: [],
    paths: ['lib/customer-data-admission.ts'],
    suites: ['lib/customer-data-admission.test.ts', 'lib/processing-workspace-grant.test.ts'],
    browsers: [],
    rows: [],
    neighbors: ['nextjs/lib/customer-data-admission.tsx', 'nextjs/lib/customer-data-admission-routes.ts', 'nextjs/lib/customer-data-gate-store.ts', 'nextjs/lib/library-shadow.ts', 'lib/customer-data-admission.ts'] },
]) {
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === binding.group), [owner] = owners;
  assert(owners.length === 1 && JSON.stringify(binding.exportedPaths) === JSON.stringify(binding.paths)
    && JSON.stringify(binding.exportedSuites) === JSON.stringify(binding.suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(binding.suites)
    && JSON.stringify([...binding.exportedBrowsers]) === JSON.stringify(binding.browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(binding.browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && binding.paths.every(p => owner.match.test(binding.prefix + p)) && binding.neighbors.every(p => !owner.match.test(p))
    && binding.rows.every(row => sharedMap.includes('\n  ' + row)),
    'UX program owner must retain exact paths, direct suites, reviewed browser rows and no broad neighbor admission: ' + binding.group);
}
assert(MARKETING_TOOLING_POSTIMAGES['nextjs/package.json'] === '0e14188df2bd9f4c5cf4a01872f56b934ef1a8699a6834d79913e442c3f7e9b8'
  && ['e2e/benchmarks.spec.ts', 'e2e/brand-tokens.spec.ts', 'e2e/film-line-stability.spec.ts', 'e2e/site-alignment.spec.ts', 'e2e/solutions-workflows.spec.ts', 'e2e/templates.spec.ts', 'e2e/type-scale.spec.ts'].every(file => PUBLIC_MARKETING_AFFECTED_BROWSER_FILES.includes(file))
  && ["['e2e/templates.spec.ts', ['1440']],", "['e2e/type-scale.spec.ts', ['1440']],", "['e2e/site-alignment.spec.ts', ['1440']],", "['e2e/brand-tokens.spec.ts', ['1440']],", "['e2e/benchmarks.spec.ts', ['1440']],", "['e2e/film-line-stability.spec.ts', ['390']],"].every(row => sharedMap.includes('\n  ' + row)),
  'Public marketing owner must keep the reviewed package.json postimage and a reviewed project row for each UX program browser suite');
// Ops capacity (2026-11-10), restated independently: the CDR worker README states the queue consumer's concurrency
// contract with wrangler.jsonc, so it selects only the worker owner and its worker checks; no other README is admitted.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.match.test('quarantine-sidecar/foundation-cdr-worker/README.md'));
  assert(owners.length === 1 && owners[0].group === 'ocr-worker' && owners[0].worker === true && !owners[0].unitFiles.length
    && ['quarantine-sidecar/foundation-cdr-worker/src/README.md', 'quarantine-sidecar/foundation-cdr-worker/docs/README.md', 'quarantine-sidecar/README.md']
      .every(p => !owners[0].match.test(p)),
    'CDR worker README must select exactly the ocr-worker owner and its worker checks (ops capacity 2026-11-10)');
}
// COPY re-review R2-N2, restated independently: public/llms.txt selects g1-copy-truth through public-marketing-surface, and
// landing-page.tsx selects copy-trust-guard through home-landing. Each path keeps exactly its one owner.
for (const [path, group, suite] of [['nextjs/public/llms.txt', 'public-marketing-surface', 'lib/g1-copy-truth.test.ts'],
  ['nextjs/components/landing-v2/landing-page.tsx', 'home-landing', 'lib/copy-trust-guard.test.ts']]) {
  const owners = AFFECTED_GROUPS.filter(owner => owner.match.test(path));
  assert(owners.length === 1 && owners[0].group === group && owners[0].unitFiles.includes(suite), `${path} must select ${suite} through ${group} (COPY re-review R2-N2)`);
}
// G8 CHANGE-NOTIFY (phase 4), restated independently: six exact paths, ten direct suites, one browser suite with its reviewed
// 390 row, no neighbour admission and no lane flag. The docs text and the outbox SQL keep their existing owners.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'change-notify'), [owner] = owners;
  const paths = ['app/api/internal/change-notify/run/route.ts', 'e2e/change-notify-docs.spec.ts', 'lib/change-notify.test.ts', 'lib/change-notify.ts', 'lib/security/route-classification.json', 'vercel.json'];
  const suites = ['lib/change-notify.test.ts', 'lib/commercial-state.test.ts', 'lib/cta-truth.test.ts', 'lib/durable-compile-orchestration.test.ts', 'lib/operational-sli-alert-route.test.ts', 'lib/production-posture.test.ts', 'lib/production-route-surface.test.ts', 'lib/route-classification.test.ts', 'lib/source-deletion-route.test.ts', 'lib/synthetic-probe.test.ts'];
  const browsers = ['e2e/change-notify-docs.spec.ts'];
  assert(owners.length === 1 && JSON.stringify(CHANGE_NOTIFY_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(CHANGE_NOTIFY_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && JSON.stringify(CHANGE_NOTIFY_AFFECTED_BROWSER_FILES) === JSON.stringify(browsers) && JSON.stringify(owner.browserFiles) === JSON.stringify(browsers)
    && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => owner.match.test('nextjs/' + p))
    && ['nextjs/app/api/internal/change-notify/replay/route.ts', 'nextjs/lib/change-notify-store.ts', 'nextjs/vercel.json.bak', 'vercel.json', 'nextjs/lib/docs-content.ts', 'supabase/migrations/20261019100000_change_notify_outbox.sql'].every(p => !owner.match.test(p))
    && sharedMap.includes("\n  ['e2e/change-notify-docs.spec.ts', ['390']],"),
    'change-notify owner must keep its six exact paths, ten direct suites and the 390 change-notify-docs browser row');
}
for (const binding of currentOwnerBindings) {
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === binding.group), [owner] = owners;
  assert(owners.length === 1 && JSON.stringify(binding.exportedPaths) === JSON.stringify(binding.paths)
    && JSON.stringify(binding.exportedSuites) === JSON.stringify(binding.suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(binding.suites)
    && !owner.browserFiles.length && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && binding.paths.every(p => owner.match.test('nextjs/' + p)) && binding.neighbors.every(p => !owner.match.test('nextjs/' + p)),
    'Current affected owner must retain exact paths, direct suites and no broad neighbor admission: ' + binding.group);
}
assert(runner.includes("const nodeFiles = plan.unitFiles.filter(file => nodeUnitTestPaths.has(file));")
  && runner.includes('const nodeUnits = nodeFiles.length ? readNodeUnitExecution(workspaceRoot, plan) : null;')
  && runner.includes('return nodeFiles.length ? { units, nodeUnits, browsers } : { units, browsers };'),
  'Affected final reader must preserve the original no-Node shape and add Node results only for a selected Node plan');
for (const binding of [
  'export async function runNodeUnit(workspaceRoot, plan)', 'export function readNodeUnitExecution(workspaceRoot, plan)',
  "resolve(reportDir, 'node-unit-receipts.json')", 'const args = buildNodeTestArgs([file])',
  "spawn(process.execPath, args, { cwd: root, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })", 'delete env.NODE_TEST_CONTEXT;',
  'planSha256: nodeDigest(JSON.stringify(plan))', 'runnerSha256: nodeDigest(readFileSync(nodeRunnerSource))',
  'receipt.executions.length !== identity.files.length', 'execution.exitCode !== 0',
  'execution.sourceSha256 !== sourceSha256 || execution.sourceAfterSha256 !== sourceSha256',
  'execution.stdoutSha256 !== nodeDigest(stdout) || execution.stderrSha256 !== nodeDigest(stderr)',
  'validateNodeFileReport(stdout, file, workspaceRoot)', 'Node file had no named executed test:',
]) assert(runner.includes(binding), 'Selected Node files require separate exact command/source/report identity and executed named tests: ' + binding);
// The final affected receipt may expose Node identities only after re-reading validated per-file evidence at the exact current head.
const nodeEvidenceReader=runner.slice(runner.indexOf('export function readNodeUnitEvidence(workspaceRoot, plan)'),runner.indexOf('async function runUnit()'));
assert(runner.includes('export function readNodeUnitExecution(workspaceRoot, plan) {\n  return readNodeUnitEvidence(workspaceRoot, plan).summary;\n}')
  &&nodeEvidenceReader.includes("if (Object.hasOwn(receipt, 'status'))")&&nodeEvidenceReader.includes("if (execution && Object.hasOwn(execution, 'status'))")
  &&nodeEvidenceReader.includes('const executions = [];')&&nodeEvidenceReader.includes("executions.push({ file, status: 'success', command: 'node', validatorNodeVersion: process.version, args, exitCode: 0, sourceSha256,")
  &&nodeEvidenceReader.includes('sourceAfterSha256: sourceSha256, stdoutSha256: nodeDigest(stdout), stderrSha256: nodeDigest(stderr), ...result')
  &&nodeEvidenceReader.includes('const result = validateNodeFileReport(stdout, file, workspaceRoot);')&&nodeEvidenceReader.includes('return { ...identity, summary, executions };'),
  'Validated Node evidence must retain the summary API while exposing only re-read per-file identities and executed counts, never asserted status labels');
const affectedChecksReader=nativeGateSource.slice(nativeGateSource.indexOf('export function readAffectedExecutedChecks('),nativeGateSource.indexOf('export function appendAffectedExecutedChecks('));
const affectedChecksAppender=nativeGateSource.slice(nativeGateSource.indexOf('export function appendAffectedExecutedChecks('),nativeGateSource.indexOf('function runGate('));
assert(nativeGateSource.includes('readAffectedExecution, readNodeUnitEvidence')&&nativeGateSource.includes('const validatedAffectedChecks = new WeakMap();')
  &&affectedChecksReader.includes('if (headSha !== plan.headSha)')&&affectedChecksReader.includes("const nodeFiles = plan.unitFiles.filter(file => file.endsWith('.mjs'));")
  &&affectedChecksReader.includes('const evidence = nodeFiles.length ? readNodeUnitEvidence(workspaceRoot, plan) : null;')
  &&affectedChecksReader.includes('JSON.stringify(execution?.nodeUnits) !== JSON.stringify(evidence.summary)')
  &&affectedChecksReader.includes("affectedUnits: execution.units ? { status: 'success', ...execution.units } : 'none selected'")
  &&affectedChecksReader.includes("affectedBrowserReports: execution.browsers.length ? { status: 'success', reports: execution.browsers } : 'none selected'")
  &&affectedChecksReader.includes("...(evidence ? { affectedNodeUnits: { status: 'success', headSha: evidence.headSha, planSha256: evidence.planSha256,")
  &&affectedChecksReader.includes('runnerSha256: evidence.runnerSha256, selectedFiles: evidence.files, ...evidence.summary, executions: evidence.executions')
  &&affectedChecksReader.includes('validatedAffectedChecks.set(checks, { serialized: JSON.stringify(checks), headSha,')
  &&affectedChecksReader.includes("planSha256: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),")
  &&affectedChecksReader.includes('scope: affectedReceiptScopeKeys.map(key => [key, JSON.stringify(plan[key])])')
  &&nativeGateSource.includes("const affectedReceiptScopeKeys = ['headSha', 'unitFiles', 'groups', 'browserFiles', 'changedPaths', 'affectedIntegration',\n  'repairAnchorSha', 'pullRequestBaseSha', 'repository', 'pullRequest', 'deferredGroups', 'runDetailIntegrity',\n  'runFullHermeticVitest', 'runWorkflowStaticGate', 'runCdrWorkerChecks', 'databaseTests'];")
  &&affectedChecksAppender.includes("if (receipt.gate !== 'passed-scoped-only') return receipt;")
  &&affectedChecksAppender.includes('validatedAffectedChecks.get(executedChecks)')&&affectedChecksAppender.includes('validated.serialized !== JSON.stringify(executedChecks)')
  &&affectedChecksAppender.includes('validated.headSha !== receipt.completedHeadSha')
  &&affectedChecksAppender.includes('validated.scope.some(([key, value]) => JSON.stringify(receipt[key]) !== value)')
  &&nativeGateSource.includes('affectedExecutedChecks = readAffectedExecutedChecks(process.cwd(), plan, affectedExecution, env.HEAD_SHA);')
  &&nativeGateSource.includes('if (plan.affectedIntegration) receipt = appendAffectedExecutedChecks(receipt, affectedExecutedChecks);')
  &&nativeGateSource.indexOf('receipt = appendAffectedExecutedChecks(receipt, affectedExecutedChecks);')<nativeGateSource.indexOf("writeFileSync('repair-receipt.json'"),
  'Affected gate must bind explicit head and plan, re-read Node identities, reject missing or mismatched summaries, retain the no-Node shape and append only an unchanged validated projection after passed-scoped-only');
// Recipe continuation admission (X08), restated independently: one finite seven-path owner (the cookbook route's [slug] matched
// literally), seven direct suites, and exactly one shared-map row per browser suite -- the continuation spec in 1440, 390, 360 and
// reduced-motion, the existing login-capability spec in 1440 only. No owner may select a browser suite the shared map cannot route.
const recipePaths=['app/auth/callback/page.tsx','app/cookbooks/[slug]/page.tsx','app/login/page.tsx','components/recipe-preflight.tsx','e2e/recipe-continuation.spec.ts','lib/recipe-intent.test.ts','lib/recipe-intent.ts'];
const recipeSuites=['lib/recipe-intent.test.ts','lib/checkout-intent.test.ts','lib/funnel-events.test.ts','lib/client-route-weight.test.ts','lib/product-claims-sync.test.ts','lib/cookbook-content.test.ts','lib/seo-surface.test.ts'];
const recipeBrowsers=['e2e/recipe-continuation.spec.ts','e2e/login-capability.spec.ts'];
const recipeOwners=AFFECTED_GROUPS.filter(owner=>owner.group==='recipe-continuation'),[recipeOwner]=recipeOwners;
assert(JSON.stringify(RECIPE_CONTINUATION_AFFECTED_PATHS)===JSON.stringify(recipePaths)&&JSON.stringify(RECIPE_CONTINUATION_AFFECTED_UNIT_FILES)===JSON.stringify(recipeSuites)
  &&JSON.stringify(RECIPE_CONTINUATION_AFFECTED_BROWSER_FILES)===JSON.stringify(recipeBrowsers)
  &&recipeOwners.length===1&&JSON.stringify(recipeOwner.unitFiles)===JSON.stringify(recipeSuites)&&JSON.stringify(recipeOwner.browserFiles)===JSON.stringify(recipeBrowsers)
  &&!recipeOwner.nativeReuse&&!recipeOwner.selector&&!recipeOwner.worker&&!recipeOwner.database&&!recipeOwner.databaseTests.length
  &&recipePaths.every(p=>AFFECTED_GROUPS.filter(owner=>owner.match.test('nextjs/'+p)).map(owner=>owner.group).join()==='recipe-continuation')
  &&AFFECTED_GROUPS.filter(owner=>owner.match.test('nextjs/app/cookbooks/page.tsx')).map(owner=>owner.group).join()==='enablement-20261017'
  &&['app/cookbooks/s/page.tsx','app/cookbooks/[id]/page.tsx','app/cookbooks/[slug]/pageXtsx','app/auth/callback/route.ts',
    'lib/recipe-intent.spec.ts','e2e/recipe-continuation-extra.spec.ts'].every(p=>!AFFECTED_GROUPS.some(owner=>owner.match.test('nextjs/'+p)))
  // B-01: two former neighbours changed in the UX program; each now has exactly one owner, never recipe-continuation.
  // Direction C (PR #183): the login layout gained the public chrome, so it is one exact public-marketing-surface path --
  // still never recipe-continuation, and still owned by exactly one group.
  &&[['lib/checkout-intent.ts','ux-billing-checkout'],['e2e/login-capability.spec.ts','ux-billing-checkout'],['app/login/layout.tsx','public-marketing-surface']]
    .every(([p,group])=>AFFECTED_GROUPS.filter(owner=>owner.match.test('nextjs/'+p)).map(owner=>owner.group).join()===group)
  &&sharedMap.split("\n  ['e2e/recipe-continuation.spec.ts', ['1440', '390', '360', 'reduced-motion']],").length===2&&sharedMap.split("\n  ['e2e/login-capability.spec.ts', ['1440']],").length===2
  &&recipeBrowsers.every(file=>sharedMap.split(file).length===2)
  &&[...recipeSuites,...recipeBrowsers].every(file=>existsSync(resolve(repo,'nextjs',file))),
  'Recipe continuation enters the affected map only as the exact seven-path owner with its seven suites, a four-project continuation row and a 1440-only login-capability row');
const unroutedAffectedBrowsers=[...new Set(AFFECTED_GROUPS.flatMap(owner=>owner.browserFiles))].filter(file=>!sharedMap.includes(`\n  ['${file}', [`));
assert(unroutedAffectedBrowsers.length===0, 'every affected owner browser suite needs its reviewed shared-map row: '+unroutedAffectedBrowsers.join(', '));
// Shared test discovery: the exact global Vitest config is a selector/static owner apart from Home, and its head content must keep every
// existing include, add only the registered mobile-view suite and leave root, runtime, JSX, alias, environment and env untouched.
const discoveryOwners=AFFECTED_GROUPS.filter(owner=>owner.match.test(VITEST_DISCOVERY_CONFIG_PATH));
assert(VITEST_DISCOVERY_CONFIG_PATH==='nextjs/vitest.config.ts'&&discoveryOwners.length===1&&discoveryOwners[0].group==='shared-test-discovery'&&discoveryOwners[0].selector===true
  &&!discoveryOwners[0].unitFiles.length&&!discoveryOwners[0].browserFiles.length&&!discoveryOwners[0].nativeReuse
  &&['nextjs/vitest.config.mts','nextjs/vitest.config.ts.bak','nextjs/eval/vitest.config.ts','vitest.config.ts'].every(p=>!AFFECTED_GROUPS.some(owner=>owner.match.test(p)))
  &&planner.includes('shared test-discovery config is absent or unreadable at head: ')&&planner.includes('unsupported shared test-discovery config change: ')
  &&JSON.stringify(vitestDiscoveryConfigFailures(globalVitest))==='[]', 'the global Vitest config must pass the finite shared test-discovery contract: '+JSON.stringify(vitestDiscoveryConfigFailures(globalVitest)));
// Library organize B2 (codex/w2-b2-20261108), restated independently: three exact paths, two direct suites, no browser suite,
// no lane flag, and the program's sketch names for these modules stay unmapped.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'library-organize-b2'), [owner] = owners;
  const paths = ['lib/library-methods.ts', 'lib/library-shadow.test.ts', 'lib/library-shadow.ts'];
  const suites = ['lib/collection-compile-run.test.ts', 'lib/library-shadow.test.ts'];
  assert(owners.length === 1 && JSON.stringify(LIBRARY_ORGANIZE_B2_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(LIBRARY_ORGANIZE_B2_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && !owner.browserFiles.length && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => AFFECTED_GROUPS.filter(o => o.match.test('nextjs/' + p)).length === 1 && owner.match.test('nextjs/' + p))
    && ['nextjs/lib/library-shadow.tsx', 'nextjs/lib/library-organize.ts', 'nextjs/lib/library-methods.test.ts', 'nextjs/lib/source-fingerprint.ts', 'nextjs/lib/topic-cluster.ts'].every(p => !owner.match.test(p)),
    'library-organize-b2 owner must keep its three exact paths, two direct suites and no neighbour admission');
}
// W2-D intake stage 1 + table DPI harness (codex/w2-d-20261108), restated independently: three exact repo-relative paths, two
// direct suites, no browser suite, no lane flag; the CDR's own files and the shared ceiling keep their owners.
{
  const owners = AFFECTED_GROUPS.filter(owner => owner.group === 'w2-d-intake-stage1'), [owner] = owners;
  const paths = ['nextjs/lib/processing-ceiling-stage1.test.ts', 'quarantine-sidecar/cdr-cloudrun/table_dpi_arena.py', 'quarantine-sidecar/cdr-cloudrun/tests/test_table_dpi_arena.py'];
  const suites = ['lib/intake-ceiling-cross-tree.test.ts', 'lib/processing-ceiling-stage1.test.ts'];
  assert(owners.length === 1 && JSON.stringify(W2_D_INTAKE_STAGE1_AFFECTED_PATHS) === JSON.stringify(paths)
    && JSON.stringify(W2_D_INTAKE_STAGE1_AFFECTED_UNIT_FILES) === JSON.stringify(suites) && JSON.stringify(owner.unitFiles) === JSON.stringify(suites)
    && !owner.browserFiles.length && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
    && paths.every(p => AFFECTED_GROUPS.filter(o => o.match.test(p)).length === 1 && owner.match.test(p))
    && ['quarantine-sidecar/cdr-cloudrun/app.py', 'shared/intakeCeiling.ts', 'quarantine-sidecar/cdr-cloudrun/table_dpi_arena.pyc', 'nextjs/lib/processing-ceiling-stage1.ts']
      .every(p => !owner.match.test(p)),
    'w2-d-intake-stage1 owner must keep its three exact paths, two direct suites and no neighbour admission');
}
// Segmented large sources (codex/large-source-segmentation-20261110, docs/adr/0006-segmented-large-sources.md), restated
// independently: the CDR's page-range suite joins the Cloud Run service owner, and the worker's segment suite stays with the
// worker owner, each owned exactly once; neither admits a neighbour.
{
  const owned = { 'quarantine-sidecar/cdr-cloudrun/tests/test_page_ranges.py': 'cdr-cloudrun-service',
    'quarantine-sidecar/foundation-cdr-worker/src/segments.test.ts': 'ocr-worker' };
  for (const [p, group] of Object.entries(owned)) {
    const groups = AFFECTED_GROUPS.filter(o => o.match.test(p)).map(o => o.group);
    assert(groups.length === 1 && groups[0] === group, `${p} must be owned by ${group} alone, not ${groups.join(',') || 'nobody'}`);
  }
  assert(['quarantine-sidecar/cdr-cloudrun/tests/test_page_ranges_v2.py', 'quarantine-sidecar/cdr-cloudrun/page_ranges.py']
    .every(p => !AFFECTED_GROUPS.some(o => o.group === 'cdr-cloudrun-service' && o.match.test(p))),
    'cdr-cloudrun-service must not admit a neighbour of the page-range suite');
  // The drop box's limits notice and its suite: one exact owner with four direct suites, nothing adjacent.
  const copyOwners = AFFECTED_GROUPS.filter(o => o.group === 'large-source-intake-copy');
  assert(copyOwners.length === 1
    && JSON.stringify(copyOwners[0].unitFiles) === JSON.stringify(['lib/compile-limits.test.ts', 'lib/intake-approval-rollout-off.test.ts', 'lib/page-count.test.ts', 'lib/workspace-existing-compile.test.ts'])
    && !copyOwners[0].browserFiles.length && !copyOwners[0].databaseTests.length && !copyOwners[0].nativeReuse
    && ['nextjs/lib/compile-limits.ts', 'nextjs/lib/compile-limits.test.ts', 'nextjs/lib/page-count.ts', 'nextjs/lib/page-count.test.ts'].every(p => AFFECTED_GROUPS.filter(o => o.match.test(p)).length === 1 && copyOwners[0].match.test(p))
    && ['nextjs/lib/compile-limits-v2.ts', 'nextjs/lib/corpus-batching.ts'].every(p => !copyOwners[0].match.test(p)),
    'large-source-intake-copy owner must keep its four exact paths, four direct suites and no neighbour admission');
}
console.log(`Workflow static gates pass. Full qualification still pending for exact CI/Launch runs at this head.`);

assert(collectorVerifier.includes("Symbol('native race final-gate generated plan')")&&collectorVerifier.includes("same(untracked,['nextjs/repair-plan.json'])")&&collectorVerifier.includes("resolve(process.argv[1])===resolve(intent.repoRoot,'nextjs/scripts/repair-scope-gate.mjs')")&&collectorVerifier.includes('if(!bytes.equals(expected))')&&collectorVerifier.includes('nativeRacePlan(normal,proof)')&&collectorVerifier.includes('before.isSymbolicLink()')&&collectorVerifier.includes('final-gate owner output refused'), 'c61 final gate alone qualifies the exact regular generated plan against a fresh sealed-selector recomputation before trusting routing flags; initial admission stays strict');
// W2-E2 answerability gate (codex/w2-e2-20261108), restated independently: one exact ten-path owner with two direct suites and
// no browser, database, worker or selector lane; the Ask route keeps its W1 owner, which selects the gate's suite; neighbours unmapped.
{
  const e2Paths=['eval/ask-quality/e2/PREREG-E2.json', 'eval/ask-quality/e2/README.md', 'eval/ask-quality/e2/e2.ts', 'eval/ask-quality/e2/metrics.test.ts', 'eval/ask-quality/e2/receipts/calibration-2026-11-08T082201899Z-99e9448d5587.json', 'eval/ask-quality/e2/receipts/holdout-2026-11-08T082317556Z-9dd7cb825748.json', 'eval/ask-quality/e2/run_e2.mjs', 'lib/answerability-shadow.ts', 'lib/answerability.test.ts', 'lib/answerability.ts'];
  const e2Suites=['eval/ask-quality/e2/metrics.test.ts', 'lib/answerability.test.ts'];
  const e2Owners=AFFECTED_GROUPS.filter(owner=>owner.group==='ask-answerability-e2'),[e2Owner]=e2Owners;
  const askRoute='nextjs/app/api/collections/[id]/ask/route.ts';
  assert(e2Owners.length===1&&JSON.stringify([...ASK_ANSWERABILITY_E2_AFFECTED_PATHS])===JSON.stringify(e2Paths)&&JSON.stringify([...ASK_ANSWERABILITY_E2_AFFECTED_UNIT_FILES])===JSON.stringify(e2Suites)
    &&JSON.stringify(e2Owner.unitFiles)===JSON.stringify(e2Suites)&&!e2Owner.browserFiles.length&&!e2Owner.databaseTests.length
    &&!e2Owner.nativeReuse&&!e2Owner.selector&&!e2Owner.worker&&!e2Owner.database
    &&e2Paths.every(p=>AFFECTED_GROUPS.filter(owner=>owner.match.test('nextjs/'+p)).map(owner=>owner.group).join()==='ask-answerability-e2')
    &&AFFECTED_GROUPS.filter(owner=>owner.match.test(askRoute)).map(owner=>owner.group).join()==='w1-remote-mcp-a1-a5'
    &&AFFECTED_GROUPS.find(owner=>owner.group==='w1-remote-mcp-a1-a5').unitFiles.includes('lib/answerability.test.ts')
    &&['nextjs/eval/ask-quality/e2/other.ts','nextjs/eval/ask-quality/e2/receipts/holdout-x.json','nextjs/lib/answerability.tsx','lib/answerability.ts']
      .every(p=>!AFFECTED_GROUPS.some(owner=>owner.match.test(p)))
    &&e2Suites.every(file=>existsSync(resolve(repo,'nextjs',file))),
    'W2-E2 answerability owner must keep its exact ten paths and two suites, leave the Ask route with w1-remote-mcp-a1-a5 and admit no neighbour');
}
// Every Repair browser row names a spec present at head and runs at least one of its tests in every project it names, read by the
// same skip reader the claim reader uses (WO-CI-7 round 4: the retire commit 2be02934 deleted one spec and left two with one test
// that skips itself outside 1440).
{
  const rows = [...sharedMap.matchAll(/\n  \['([^']+)', \[([^\]]*)\]\],/g)].map(([, file, list]) => [file, [...list.matchAll(/'([^']+)'/g)].map(match => match[1])]);
  assert(rows.length === (sharedMap.match(/\n  \['/g) ?? []).length && rows.length > 0, 'every shared browser row must be read as a file and a literal project list');
  const dead = [];
  for (const [file, projects] of rows) {
    const path = resolve(repo, 'nextjs', file);
    if (!existsSync(path)) { dead.push(`${file}: absent at head`); continue; }
    const source = readFileSync(path, 'utf8');
    for (const project of projects) { const reason = specSelfSkipReason(source, project); if (reason) dead.push(`${file} [${project}]: ${reason}`); }
  }
  assert(!dead.length, 'a Repair browser row runs nothing: ' + dead.join('; '));
}
// V34 program owners (WO-CI-7, D-1, D-4, K1-K5 and round 3), restated independently: each owner exists once with exact paths and
// selects at least one suite the Repair job itself executes (an external check never counts; a Node suite counts only when the Repair
// Node runner registers it), and every external check is a claim that the named workflow job's exact step runs the file, read here
// from that workflow, the Playwright config, the Vitest include and the spec itself at this head. A pending owner holds paths a running
// lane adds: a suite it names that is absent at this head must be one of its own paths, so only the change that adds it can select it.
// Round 8: one was pending, WO-CI-16's (its two new paths); it left pendingPins when that lane merged. Train 2026-11-24: one is pending,
// codex/v34-an-8's two routes, whose suites both exist here, so its merge needs no edit of this file.
{
  const pins = [['v34-shell', 62, 24, 3, 0], ['v34-route-registry', 6, 55, 2, 0], ['v34-world', 30, 23, 2, 0], ['v34-route-bodies', 303, 64, 3, 0],
    ['v34-guard-suites', 16, 17, 1, 0], ['korean-surface-removal', 7, 7, 1, 0], ['proposals-library', 18, 11, 0, 1],
    ['workspace-journey', 8, 3, 0, 1], ['compile-pipeline', 15, 12, 0, 2], ['world-temporal-lens', 13, 6, 0, 2], ['control-plane', 5, 3, 0, 0],
    ['developer-surface', 40, 24, 0, 0], ['tenant-isolation', 6, 5, 0, 0], ['billing-reconciliation', 12, 7, 0, 1],
    ['v34-home', 2, 1, 2, 0], ['v34-changes-contract', 1, 1, 1, 0], ['v34-catalog', 6, 12, 1, 0], ['v34-repointed-specs', 2, 0, 2, 0],
    // WO-MIG-GUARD-1: db-harness takes the migration redefinition guard, allowlist and suite (19 -> 22 paths, 9 -> 10 Node suites).
    // WO-TRAIN-2: db-harness takes the member-scope race script and its suite (17 -> 19 paths, 8 -> 9 Node suites).
    ['v34-qa-harness', 10, 0, 2, 2], ['db-harness', 22, 10, 0, 0], ['agent-proposals', 5, 2, 0, 0],
    ['proposals-decision-path', 3, 6, 0, 0], ['agent-grants', 6, 5, 0, 0], ['proposal-executors', 5, 4, 0, 0], ['agent-access-panel', 3, 1, 0, 1],
    ['agent-mcp-route', 19, 14, 0, 0], ['v34-retained-shell', 2, 1, 0, 1],
    // Round 8: the release head's 28 unowned paths, in eight owners (db-harness took the plan-allowance race: 15 -> 17 paths, 7 -> 8 suites).
    ['catalog-meters', 8, 4, 0, 0], ['workspace-e2e-fixtures', 2, 0, 11, 1], ['page-meter-cohort', 3, 4, 0, 0], ['sale-opening', 2, 7, 0, 0],
    ['sitemap-shallow', 1, 1, 0, 0], ['v34-held-feature', 3, 3, 6, 0], ['v34-in-sentence-guard', 4, 5, 2, 0], ['v34-frame', 5, 3, 1, 0],
    // WO-CI-16 merged: its pending owner is a program owner now.
    ['v34-shell-client-weight', 2, 2, 0, 0],
    // WO-REL-4's five paths (the one server-side source-availability fact and what renders from it).
    ['source-availability', 5, 4, 0, 0],
    // WO-CI-16d: the root stylesheet list and the dev page that now imports the workspace sheets itself.
    ['root-stylesheet-scope', 2, 2, 0, 0],
    // Train 2026-11-24 (WO-TRAIN-1): six owners for the train lanes' paths: WO-C-T1's acting workspace (the spec a Product QA claim at 390),
    // WO-C-T3's member scope, WO-E-CON-1's provider pages, WO-CEN-1's census, WO-LOC-3/7's developer channel, WO-D19-12's key inventory.
    // WO-TRAIN-2: member-source-scope takes the suite that drives the world and run-events routes (17 -> 18 paths, 10 -> 11 suites);
    // developer-channel takes the clean-install suite, now a registered Node suite (3 -> 4 paths, 2 -> 3 suites).
    // Failed compile job retry (2026-12-11): the retry route's handler suite joins member-source-scope as an owned path (25 -> 26 paths; suites unchanged at 17).
    ['acting-workspace', 13, 9, 0, 1], ['member-source-scope', 26, 17, 0, 0], ['connector-provider-qualification', 17, 1, 0, 0],
    ['format-census', 2, 1, 0, 0], ['developer-channel', 4, 3, 0, 0], ['developer-keys-inventory', 1, 1, 0, 0],
    // WO-TRAIN-2: codex/v34-an-8 merged (9a258268), so its pending owner is a program owner now; its suite imports both routes at head.
    ['agent-audit-routes', 2, 2, 0, 0],
    // Train 2026-11-26 (WO-TRAIN-5): nine owners for the paths the train's later lanes added (WO-ASK-0, WO-WS-1/2/4, WO-KS-2/3, WO-BIG-2, WO-RTR-1/2,
    // WO-C-T2, WO-AN-9, the compile stage line); WO-WS-1's spec is a Product QA claim at 1440, the U37 DB-clock suite a registered Node suite.
    // WO-PROJ-K2: member-source-scope 18 -> 24 paths, 11 -> 16 suites; ask-verbatim-windows 6 -> 8 paths, 11 -> 13 suites.
    // BACKLOG #23 option B: unit-quarantine route + suite join (8 -> 10, 13 -> 15).
    // Retrieval C/D characterisation suite joins (11 -> 12, 16 -> 17).
    ['ask-verbatim-windows', 12, 17, 0, 0],
    ['workspace-active-world', 3, 2, 0, 1],
    // LoCoMo retrieval fix (flag-gated, default OFF): a new owner (6 paths, 6 suites), so the group count goes from sixty to sixty-one.
    ['ask-facet-retrieval', 6, 6, 0, 0],
    ['workspace-product-frame', 5, 2, 2, 0],
    ['compile-source-stages', 3, 1, 0, 0],
    ['knowledge-steward-patch', 5, 5, 0, 0],
    ['global-collection-compile', 3, 2, 0, 0],
    ['router-shadow', 16, 6, 0, 0],
    // jev-gate-control-plane (A1 prep + K2): the control plane, the single-dispatch handler, its internal route and their two suites (5 paths, 2 suites); the J02/G0-G8 gateway port adds its two suites (7 paths, 4 suites).
    // Active routing (2026-12-25) adds its suite and the status tool module (9 paths, 5 suites).
    ['jev-gate-control-plane', 9, 5, 0, 0],
    ['workspace-payer-entitlement', 1, 1, 0, 0],
    ['agent-u37-matrix', 3, 2, 0, 0],
    // WO-WS-5: the workspace draws its active World (one owner, one suite).
    ['workspace-world-picture', 4, 1, 0, 0],
    // WO-MCP-3C: the real-host proof harness and its one suite (2 paths, 1 suite); a new owner, so the group count goes from fifty-five to fifty-six; WO-RTR-17 adds the fifty-seventh and W-E2E-7 the fifty-nineh.
    ['mcp-host-proof', 2, 1, 0, 0],
    // WO-RTR-17: the arena-receipt.v1 consumer (5 paths, 3 suites: its own two and the activation gate's).
    ['router-arena-receipt', 5, 3, 0, 0],
    // W-E2E-7: the source-request tools' suite.
    ['agent-source-requests', 1, 1, 0, 0],
    // W-E2E-11: the person's re-run and recovery of a source (eight paths, four suites).
    ['source-reprocess', 8, 4, 0, 0],
    // s56: the delete control on a source's row (two paths, one suite).
    ['source-delete', 2, 1, 0, 0]];
  // Train 2026-11-24 (WO-TRAIN-1): codex/v34-an-8's two routes were pending; WO-TRAIN-2: that lane merged, so none is pending.
  const pendingPins = [];
  // Paths another owner keeps that also select a program owner's suite (round 5: WO-CI-6B's shell suite for the /explore page and stage).
  const boundPins = { 'v34-retained-shell': ['app/explore/page.tsx', 'components/explore/explore-stage.module.css', 'components/explore/explore-stage.tsx'] };
  const nodeRegistry = runner.split('\n').find(line => line.startsWith('const nodeUnitTestPaths = new Set(')) ?? '';
  const readRepoFile = path => existsSync(resolve(repo, path)) ? readFileSync(resolve(repo, path), 'utf8') : null;
  // Repair runs only part of the file: every planned run of it carries a grep or a grep-invert.
  const repairRunsPart = file => { const runs = planBrowserRuns([file], false); return runs.length > 0 && runs.every(run => run.grep || run.grepInvert); };
  assert(JSON.stringify(Object.keys(V34_PROGRAM_AFFECTED_OWNERS)) === JSON.stringify(pins.map(([group]) => group))
    && JSON.stringify(Object.keys(V34_PROGRAM_PENDING_OWNERS)) === JSON.stringify(pendingPins.map(([group]) => group)), 'V34 program owners must be exactly the sixty-two reviewed groups and no pending group');
  for (const [pending, [group, pathCount, unitCount, browserCount, externalCount]] of [...pins.map(pin => [false, pin]), ...pendingPins.map(pin => [true, pin])]) {
    const declared = (pending ? V34_PROGRAM_PENDING_OWNERS : V34_PROGRAM_AFFECTED_OWNERS)[group], owners = AFFECTED_GROUPS.filter(owner => owner.group === group), [owner] = owners;
    const external = Object.keys(owner?.externalChecks ?? {});
    const present = file => existsSync(resolve(repo, 'nextjs', file)) || (pending && declared.paths.includes(file));
    const bound = declared.boundPaths ?? [];
    const boundOwners = path => AFFECTED_GROUPS.filter(o => o.match.test('nextjs/' + path)).map(o => o.group);
    assert(owners.length === 1 && owner.requireExecutedCheck === true && declared.paths.length === pathCount && owner.unitFiles.length === unitCount && owner.browserFiles.length === browserCount && external.length === externalCount
      && JSON.stringify([...owner.unitFiles]) === JSON.stringify([...declared.unitFiles]) && JSON.stringify([...owner.browserFiles]) === JSON.stringify([...declared.browserFiles])
      // A pending owner may select nothing yet (a spec with no Repair row): built with requireExecutedCheck, it fails the map closed.
      && (unitCount + browserCount > 0 || pending) && !owner.databaseTests.length && !owner.nativeReuse && !owner.selector && !owner.worker && !owner.database
      && declared.paths.every(p => AFFECTED_GROUPS.filter(o => o.match.test('nextjs/' + p)).map(o => o.group).join() === group)
      && JSON.stringify([...bound]) === JSON.stringify(boundPins[group] ?? [])
      && bound.every(p => existsSync(resolve(repo, 'nextjs', p)) && boundOwners(p).includes(group) && boundOwners(p).some(g => g !== group) && !declared.paths.includes(p))
      && declared.paths.every(p => !owner.match.test(p) && !owner.match.test('nextjs/' + p + '.bak'))
      && [...owner.unitFiles, ...owner.browserFiles, ...external].every(present)
      && owner.unitFiles.every(file => !file.endsWith('.mjs') || nodeRegistry.includes(`'${file}'`)) && owner.browserFiles.every(file => sharedMap.includes(`\n  ['${file}', [`))
      && external.every(file => !owner.unitFiles.includes(file) && (!owner.browserFiles.includes(file) || repairRunsPart(file)))
      && external.filter(file => file.endsWith('.spec.ts')).every(file => !sharedMap.includes(`'${file}'`) || repairRunsPart(file))
      && external.filter(file => file.endsWith('.mjs')).every(file => !nodeRegistry.includes(`'${file}'`)),
      'V34 program owner must keep its exact paths, at least one executed suite and its external checks: ' + group);
    for (const file of external) {
      const refused = externalCheckClaimFailures(file, owner.externalChecks[file], readRepoFile);
      assert(!refused.length, 'V34 external check claim does not hold at this head: ' + refused.join('; '));
    }
  }
  const unexecuted = Object.keys(V34_PROGRAM_UNEXECUTED_PATHS);
  assert(unexecuted.length === 0, 'every program path has an owner that executes something at this head; a path listed as unexecuted must be pinned here with its reason');
  // The V34 harness in the Repair browser stage: the self-test under v34-selftest without its one WebKit case (the only case that launches
  // WebKit, which this job does not install), and the matrix's SEO and held-route passes under v34-chromium against the production-mode server.
  const selftest = readRepoFile('nextjs/e2e/v34-support.selftest.spec.ts')?.replace(/\r\n/g, '\n') ?? '', matrix = readRepoFile('nextjs/e2e/v34-matrix.spec.ts')?.replace(/\r\n/g, '\n') ?? '';
  const webkitCase = selftest.indexOf(`test("${V34_SELFTEST_WEBKIT_CASE}"`), webkitLaunch = selftest.indexOf('webkit.launch('), nextCase = selftest.indexOf('\n  test(', webkitCase + 1);
  assert(JSON.stringify(planBrowserRuns(['e2e/v34-matrix.spec.ts', 'e2e/v34-support.selftest.spec.ts'], false)) === JSON.stringify([
    { kind: 'project', project: 'v34-selftest', files: ['e2e/v34-support.selftest.spec.ts'], grepInvert: V34_SELFTEST_WEBKIT_CASE },
    { kind: 'project', project: 'v34-chromium', files: ['e2e/v34-matrix.spec.ts'], grep: '@pass:(seo|held)', env: { V34_SERVER_MODE: 'production' } }])
    && webkitCase > 0 && webkitCase < webkitLaunch && webkitLaunch < nextCase && selftest.indexOf('webkit.launch(', webkitLaunch + 1) < 0
    && matrix.includes('const serverMode = process.env.V34_SERVER_MODE === "production" ? "production" : "qa";') && matrix.includes('`@pass:${pass}`')
    && matrix.includes('tags("*", "*", "seo")') && matrix.includes('tags("*", "*", "held")')
    && runner.includes("if (planned.grepInvert) args.push('--grep-invert', planned.grepInvert);") && runner.includes('...browserEnv, ...planned.env, PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath')
    && runner.includes('delete env.V34_SHOW_HELD;') && !repair.includes('V34_SHOW_HELD'),
    'the V34 harness must run in the Repair browser stage: the self-test without only its WebKit case, the matrix SEO and held passes in production mode');
  const pageMeter = AFFECTED_GROUPS.filter(owner => owner.group === 'page-meter');
  const database = AFFECTED_GROUPS.filter(owner => owner.group === 'database-contract');
  const pgtap = ['supabase/tests/agent_proposals.sql', 'supabase/tests/catalog_v2_offer_codes.sql', 'supabase/tests/foundation_page_meter.sql', 'supabase/tests/library_label_decisions.sql', 'supabase/tests/world_change_proposals.sql'];
  assert(pageMeter.length === 1 && pageMeter[0].match.test('nextjs/lib/billing-ledger-replay.ts') && pageMeter[0].unitFiles.includes('lib/billing-ledger-replay.test.ts')
    && !pageMeter[0].unitFiles.includes('lib/billing-ledger-replay.db.test.ts') && pageMeter[0].externalChecks === undefined
    && database.length === 1 && database[0].database === true && JSON.stringify([...database[0].databaseTests]) === JSON.stringify(pgtap) && JSON.stringify([...DATABASE_CONTRACT_DATABASE_TESTS]) === JSON.stringify(pgtap)
    && pgtap.every(file => existsSync(resolve(repo, file))) && database[0].match.test('supabase/drafts/rollback-20261117130000-agent-proposals.sql')
    && planner.includes('named external owner check is absent at head: ') && planner.includes('selects no check the Repair job executes: ')
    && planner.includes('name different runners for one external check: ') && planner.includes('externalCheckClaimFailures(file, externalChecks.get(file).claim, readClaimSource)'),
    'page-meter must own the ledger replay without an unrun claim, database-contract must select the five program pgTAP files, and the map must refuse an absent or unheld external check, two runners for one file and an owner that executes nothing');
}
console.log('V34 program owners: sixty-two exact owners (one binding the /explore paths to its checks, the /explore key spec, the one-path spec, the acting-workspace spec and the active-World Ask spec verified Product QA claims) and none pending (codex/v34-an-8\'s two routes merged and moved), every external claim read at head (the V34 matrix job included), no program path unexecuted, every Repair browser row runs something, the V34 harness and the database harness run by the Repair job, page-meter and database-contract additions verified.');
