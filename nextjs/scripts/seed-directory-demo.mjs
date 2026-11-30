#!/usr/bin/env node
/*
  WO-MCP-DIRECTORY: the reviewer workspace for the OpenAI and Claude directory reviews.

    node scripts/seed-directory-demo.mjs plan     --user-id <uuid> --expires 2026-12-31 [--current-cohort "pilot-a,pilot-b"]
    node scripts/seed-directory-demo.mjs apply    --user-id <uuid> --expires 2026-12-31 --apply
    node scripts/seed-directory-demo.mjs teardown --user-id <uuid> --apply

  Default is a dry run: it prints the plan and writes nothing. `apply` and `teardown` write only when BOTH
  `--apply` is passed AND TAVONEL_DIRECTORY_DEMO_TARGET equals the host of NEXT_PUBLIC_SUPABASE_URL (the env
  var names the target, so a stray shell cannot hit another project). The service-role key is read from
  SUPABASE_SERVICE_ROLE_KEY and is never printed.

  What this script does, and what it deliberately does not:
  - It checks the four synthetic FP-200 documents (repository-owned, already public at /explore-sample/) against
    their pinned sha256, so what the reviewer's workspace holds is provably these bytes.
  - It derives the reviewer's own workspace key from the reviewer's user id (the same rule as
    lib/foundation-pilot.ts foundationWorkspaceId) and composes the TAVONEL_REMOTE_MCP_COHORT value that adds
    it. It never writes that env var and never accepts `all`: the reviewer must not need the all-cohort.
  - `apply` writes ONE row: an owner grant in foundation_account_access_grants (the entitlement the token
    endpoint's authorizeFoundationSessionProduct reads). It refuses to touch a grant that is not one of its own.
  - It does NOT upload or compile. The upload -> compile -> activate path has consent and approval steps that
    belong to the signed-in reviewer; it is done through the product (receipts/WO-MCP-DIRECTORY/runbook), and
    `verify-sql` prints the read-only queries that prove the result (4 sources, exactly 1 active World).
  - The grant table has no expiry column. The expiry date is written into the grant's note and `teardown`
    sets active=false; nothing expires it by itself (see the proposal in the notes).
*/
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const GRANT_NOTE_PREFIX = "directory reviewer";
export const COHORT_MAX = 3;
export const MAX_REVIEW_DAYS = 60;
const WORKSPACE = /^pilot-[A-Za-z0-9]{1,16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The four synthetic documents, as served at https://tavonel.com/explore-sample/<name>. Hashes from nextjs/public/explore-sample/. */
export const FIXTURES = Object.freeze([
  { name: "fp-200-maintenance-manual-revB.pdf", sha256: "1738896a4f79d2dc06930ccccb78940c579b0a91d80487afc56155beb9b11c5a", says: "revision B: full service every 1,500 operating hours; zero pressure at gauge PG-11 before any fastener is removed" },
  { name: "fp-200-maintenance-manual-revC.pdf", sha256: "e8772bf183ab5bb284ab5da62870609ebd79b4bf5bec51ed70c68e2fe4ee48e4", says: "revision C: every 2,000 operating hours, replacing the 1,500 hour interval of revision B; same PG-11 step" },
  { name: "fp-200-change-notice-CN-2026-03.pdf", sha256: "50ebc0931467f3770edc54318a6f19e88f0a17d3fbd0389acc4ec89567cc86bf", says: "CN-2026-03: interval 1,500 to 2,000 from revision C; revision B superseded" },
  { name: "fp-200-service-log-2026.pdf", sha256: "6190995ab7f69629704b8c1a2ea03c1759d570cd3e61dd98d92ef4556574d95e", says: "service log Jan-Mar 2026: mechanical seal replaced 14 February 2026 after depressurising" },
]);

/** Questions a reviewer can check against the public PDFs. The numbers are the documents' own, not measurements. */
export const EXPECTED_ANSWERS = Object.freeze([
  { id: "P2", prompt: "What is the current full-service interval for feedwater pump FP-200? Cite the source.", mustContain: ["2,000"], source: "fp-200-maintenance-manual-revC.pdf / fp-200-change-notice-CN-2026-03.pdf" },
  { id: "P3", prompt: "What interval did revision B give, and which document replaced it?", mustContain: ["1,500", "CN-2026-03"], source: "fp-200-maintenance-manual-revB.pdf / fp-200-change-notice-CN-2026-03.pdf" },
  { id: "P4", prompt: "When was the FP-200 mechanical seal last replaced? Show me the exact cited text.", mustContain: ["14 February 2026"], source: "fp-200-service-log-2026.pdf" },
  { id: "P5", prompt: "What must a technician do before removing any fastener when replacing the seal?", mustContain: ["PG-11"], source: "fp-200-maintenance-manual-revB.pdf / fp-200-maintenance-manual-revC.pdf" },
]);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Every fixture's bytes must equal its pinned hash. `read(name)` returns the bytes. Returns the rows; throws on the first mismatch. */
export function verifyFixtures(read) {
  return FIXTURES.map((fixture) => {
    const bytes = read(fixture.name);
    const actual = sha256(bytes);
    if (actual !== fixture.sha256) throw new Error(`fixture ${fixture.name}: sha256 ${actual} does not match the pinned ${fixture.sha256}`);
    return { name: fixture.name, sha256: actual, bytes: bytes.length };
  });
}

/** Same rule as lib/foundation-pilot.ts foundationWorkspaceId; lib/seed-directory-demo.test.ts pins the two together. */
export function workspaceKeyFor(userId) {
  if (!UUID.test(userId)) throw new Error("--user-id must be the reviewer account's uuid (auth.users.id)");
  return `pilot-${userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
}

/** The cohort value that adds the reviewer's key to the keys already admitted. Never `all`; never more than COHORT_MAX; never a duplicate. */
export function composeCohort(current, reviewerKey) {
  if (!WORKSPACE.test(reviewerKey)) throw new Error("reviewer key is not a pilot workspace key");
  const text = (current ?? "").trim();
  if (text === "all") throw new Error("the cohort is already 'all': the reviewer is admitted by the entitlement grant alone, nothing to compose");
  const keys = text === "" ? [] : text.split(",").map((key) => key.trim());
  if (!keys.every((key) => WORKSPACE.test(key))) throw new Error("--current-cohort is not a comma list of pilot-* workspace keys");
  if (keys.includes(reviewerKey)) throw new Error(`the reviewer key ${reviewerKey} is already in the cohort: it must be its own, distinct from every customer key`);
  if (keys.length + 1 > COHORT_MAX) throw new Error(`the cohort would hold ${keys.length + 1} keys; the limit is ${COHORT_MAX}. Free a slot or wait for the 'all' stage`);
  return [...keys, reviewerKey].join(",");
}

/** Whole days from `now` to the YYYY-MM-DD expiry (end of that UTC day). */
export function daysUntil(expires, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expires)) throw new Error("--expires must be YYYY-MM-DD");
  const end = Date.parse(`${expires}T23:59:59Z`);
  if (!Number.isFinite(end)) throw new Error("--expires is not a date");
  return (end - now.getTime()) / 86_400_000;
}

/** The one grant row. Studio plan, billing and trial exempt (the review account is an operator entitlement, not a purchase). */
export function grantRow(userId, expires, now = new Date()) {
  workspaceKeyFor(userId);
  const days = daysUntil(expires, now);
  if (days <= 0) throw new Error("--expires is in the past");
  if (days > MAX_REVIEW_DAYS) throw new Error(`--expires is ${Math.floor(days)} days away; a review account lives at most ${MAX_REVIEW_DAYS} days`);
  const note = `${GRANT_NOTE_PREFIX} WO-MCP-DIRECTORY; expires ${expires}; teardown seed-directory-demo.mjs teardown`;
  if (note.length > 240) throw new Error("grant note exceeds the 240 character column limit");
  return { user_id: userId, grant_kind: "owner", access_plan: "studio_access", billing_exempt: true, trial_exempt: true, active: true, note };
}

/** The write gate: `--apply` AND the env var naming the project host. Returns the Supabase config; the key is never part of any printed value. */
export function writeGate(argv, env) {
  if (!argv.includes("--apply")) throw new Error("dry run: pass --apply to write");
  const url = (env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim();
  const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  if (!url.startsWith("https://") || key.length < 32) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set");
  const target = (env.TAVONEL_DIRECTORY_DEMO_TARGET ?? "").trim();
  if (target === "") throw new Error("TAVONEL_DIRECTORY_DEMO_TARGET must name the Supabase host this write is for");
  const host = new URL(url).host;
  if (target !== host) throw new Error(`TAVONEL_DIRECTORY_DEMO_TARGET (${target}) is not the configured Supabase host (${host}); refusing`);
  return { url, key, host };
}

/** Read-only SQL for the Supabase connector: the post-conditions of PLAN steps 6-9 and 11. */
export function verifySql(userId) {
  const key = workspaceKeyFor(userId);
  return [
    `-- the reviewer belongs to no other workspace (expect only ${key})`,
    `select workspace_key, role, state from foundation_workspace_members where user_id = '${userId}';`,
    `-- exactly one active World (expect 1)`,
    `select count(*) from foundation_active_worlds where workspace_key = '${key}';`,
    `-- the grant is the only entitlement row (expect 1 row, active, note starts '${GRANT_NOTE_PREFIX}')`,
    `select user_id, access_plan, billing_exempt, trial_exempt, active, note from foundation_account_access_grants where user_id = '${userId}';`,
  ];
}

/** Everything the lead needs, with no secret in it. */
export function buildPlan({ userId, expires, currentCohort, now = new Date(), read }) {
  const workspaceKey = workspaceKeyFor(userId);
  return {
    workspaceKey,
    fixtures: verifyFixtures(read),
    grant: grantRow(userId, expires, now),
    cohort: currentCohort === undefined ? null : { before: currentCohort, after: composeCohort(currentCohort, workspaceKey) },
    expectedAnswers: EXPECTED_ANSWERS,
    verifySql: verifySql(userId),
    manual: [
      "founder: create the review-only Google account, 2-Step Verification off, sign in once from a clean profile (TAVONEL never sees the password)",
      "founder: accept the processing terms in /workspace",
      `lead: upload the four files above unchanged, compile once, activate once; the World must be the only one in ${workspaceKey}`,
      "lead: set TAVONEL_REMOTE_MCP_COHORT to cohort.after (names, not secrets) with the next build, only while the cohort is not 'all'",
      "teardown after each review decision: see runbook section 'Revoke'",
    ],
  };
}

async function rest(config, path, init) {
  const headers = { apikey: config.key, "content-type": "application/json", ...(init.headers ?? {}) };
  if (!config.key.startsWith("sb_secret_")) headers.authorization = `Bearer ${config.key}`;
  const response = await fetch(`${config.url}/rest/v1/${path}`, { ...init, headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path.split("?")[0]} -> ${response.status}`);
  return response;
}

/** Writes the grant. Refuses to overwrite a grant that is not this script's own (an operator's founder grant, for one). */
export async function applyGrant(config, row) {
  const existing = await (await rest(config, `foundation_account_access_grants?user_id=eq.${row.user_id}&select=user_id,note`, { method: "GET" })).json();
  if (existing.length > 0 && !String(existing[0].note ?? "").startsWith(GRANT_NOTE_PREFIX)) {
    throw new Error("a grant already exists for this user and is not a directory reviewer grant; refusing to overwrite it");
  }
  await rest(config, "foundation_account_access_grants?on_conflict=user_id", {
    method: "POST",
    headers: { prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{ ...row, updated_at: new Date().toISOString() }]),
  });
}

/** Deactivates the grant (never deletes it: the row is the record of what was granted). Only this script's own grant. */
export async function revokeGrant(config, userId) {
  const query = `foundation_account_access_grants?user_id=eq.${userId}&note=like.${encodeURIComponent(GRANT_NOTE_PREFIX)}*&select=user_id`;
  const response = await rest(config, query, { method: "PATCH", headers: { prefer: "return=representation" }, body: JSON.stringify({ active: false, updated_at: new Date().toISOString() }) });
  return (await response.json()).length;
}

function option(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const command = argv[0] && !argv[0].startsWith("--") ? argv[0] : "plan";
  const userId = option(argv, "--user-id");
  if (!userId) throw new Error("--user-id is required (the review-only account's auth.users.id)");
  const read = (name) => readFileSync(fileURLToPath(new URL(`../public/explore-sample/${name}`, import.meta.url)));
  if (command === "teardown") {
    const key = workspaceKeyFor(userId);
    if (!argv.includes("--apply")) {
      console.log(JSON.stringify({ mode: "dry-run", command, workspaceKey: key, wouldDo: "set active=false on this user's directory-reviewer grant", manual: ["delete the reviewer's tvnl_mcp_ keys (workspace > Developers)", "drop the reviewer key from TAVONEL_REMOTE_MCP_COHORT unless it is 'all'", "remove the connector in the ChatGPT and Claude test workspaces", "founder: change the reviewer Google password"] }, null, 2));
      return 0;
    }
    const config = writeGate(argv, env);
    console.log(JSON.stringify({ mode: "applied", command, workspaceKey: key, grantsDeactivated: await revokeGrant(config, userId) }, null, 2));
    return 0;
  }
  const expires = option(argv, "--expires");
  if (!expires) throw new Error("--expires YYYY-MM-DD is required (at most 60 days ahead)");
  const plan = buildPlan({ userId, expires, currentCohort: option(argv, "--current-cohort"), read });
  if (command === "plan" || !argv.includes("--apply")) {
    console.log(JSON.stringify({ mode: "dry-run", command, ...plan }, null, 2));
    return 0;
  }
  if (command !== "apply") throw new Error(`unknown command ${command}`);
  const config = writeGate(argv, env);
  await applyGrant(config, plan.grant);
  console.log(JSON.stringify({ mode: "applied", command, workspaceKey: plan.workspaceKey, grant: { ...plan.grant }, next: plan.manual }, null, 2));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code), (error) => { console.error(`seed-directory-demo: ${error.message}`); process.exit(1); });
}
