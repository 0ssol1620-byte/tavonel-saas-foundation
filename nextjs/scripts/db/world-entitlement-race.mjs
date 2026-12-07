/**
 * Concurrency races of the catalog entitlement store (migration 20261207010000, WO-CN-17; threat T-16: "refund/chargeback/takedown
 * revokes in the same transaction as the webhook; after commit every read refuses") against a real PostgreSQL 17, through real psql
 * sessions as service_role.
 *
 *   LOCAL_RACE_TEST=1 node scripts/db/local-cluster.mjs up --port 55439
 *   LOCAL_RACE_TEST=1 [RACE_SEED=n] [RACE_ITERATIONS=1000] [RACE_PORT=55439] [RACE_RECEIPT_DIR=<dir>] \
 *     [PSQL_BIN=<psql>] node scripts/db/world-entitlement-race.mjs
 *
 * Every iteration runs seven scenarios in a seeded order, each on two sessions plus an observer (the superuser, which seeds, reads the
 * tables service_role has no grant on and watches pg_stat_activity). Where the schedule matters, the first session holds its transaction
 * open while the second blocks, and "blocked" is observed in pg_stat_activity, not assumed:
 *   MOUNT_VS_REVOKE   a revoke holds the entitlement in an open transaction; a mount of it blocks on `for share`; the revoke commits:
 *                     the mount answers world_entitlement_inactive and no mount row stands on the refunded entitlement.
 *   REVOKE_VS_MOUNT   a mount holds its transaction open; a revoke blocks; the mount commits; the revoke commits and removes that mount
 *                     in the same call (mountsRemoved 1).
 *   TWO_REVOKES       a refund holds the row; a takedown blocks on `for update`; the refund commits: the takedown is a replay (revoked 0),
 *                     the first reason stays.
 *   READ_AFTER_COMMIT a reader session reads the mount in a loop while a revoke commits: every read that STARTED after the commit was
 *                     acknowledged answers none, and no read answers active after one has answered none (no resurrection).
 *   GRANT_REPLAY      a grant by order holds its transaction open; the same order's grant blocks on the advisory lock; the first commits:
 *                     the second answers the same entitlement with created false, never a unique violation, and one row exists.
 *   CROSS_TENANT      the other workspace (which holds a mounted entitlement of its own, on the same order reference) first lists, tries to
 *                     unmount this workspace's mount, revokes this workspace's entitlement by id (world_entitlement_not_found) and revokes by
 *                     the shared order (its own entitlement only): it sees none of this workspace's rows, changes none of them. Then it tries
 *                     to mount, and to read the mount of, this workspace's entitlement while its own revoke is in flight:
 *                     world_mount_not_found and none, and no mount row appears in the other workspace.
 *   TAKEDOWN          a listing takedown holds its transaction open; a mount of one of its entitlements blocks; the takedown commits:
 *                     both workspaces' entitlements are takedown, the mount is refused, no mount of the listing remains.
 * After every scenario the observer asserts the three standing invariants on this run's workspaces: no mount stands on a non-active
 * entitlement; no mount sits in another workspace or listing than its entitlement's; at most one active entitlement per (workspace,
 * listing).
 * A schedule whose waiter never blocked is still checked by the order-independent invariants, which is what a mount that reads the
 * entitlement without `for share` (or a revoke that leaves mounts) violates.
 *
 * The seed fixes the schedule, not the OS interleaving. On the first violated invariant the run stops and prints the seed; it never
 * edits SQL. Not covered: PostgREST transport, the TypeScript wrappers and routes (their unit tests), multi-instance clocks.
 */
import { spawn } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { dsnFor } from "./local-cluster.mjs";
import { mulberry32, validateEnvironment } from "./job-lease-race.mjs";

export { mulberry32, validateEnvironment };

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
export const SCENARIOS = ["MOUNT_VS_REVOKE", "REVOKE_VS_MOUNT", "TWO_REVOKES", "READ_AFTER_COMMIT", "GRANT_REPLAY", "CROSS_TENANT", "TAKEDOWN"];
export const INVARIANTS = {
  MOUNT_VS_REVOKE: "a mount that waited on a revoke is refused world_entitlement_inactive; no mount row stands on the refunded entitlement; the revoke removed what it had to",
  REVOKE_VS_MOUNT: "a revoke that waited on a mount removes that mount in the same call (mountsRemoved 1); no mount row stands on the refunded entitlement",
  TWO_REVOKES: "of two concurrent revokes exactly one changes the entitlement (revoked 1) and the other is a replay (revoked 0); the first reason stays; no mount remains",
  READ_AFTER_COMMIT: "every read that started after the revoke's commit was acknowledged answers none; no read answers active after one answered none",
  GRANT_REPLAY: "two concurrent grants of one order give one entitlement: one created, one replay of the same id, never an unknown error; one row",
  CROSS_TENANT: "another workspace cannot list, unmount, revoke (by id or by a shared order reference), mount or read this workspace's entitlement or mount (not found, none, removed 0) and gains no mount row; its own entitlement of the shared order is still revoked",
  TAKEDOWN: "a takedown flips every active entitlement of the listing in every workspace (revoked 2) and leaves no mount of it; a mount that waited on it is refused",
  STANDING: "no mount on a non-active entitlement; no mount in another workspace or listing than its entitlement's; at most one active entitlement per workspace and listing",
  ERR: "every refusal is exactly one known error token",
};
export const KNOWN_REFUSALS = new Set([
  "world_entitlement_inactive", "world_mount_not_found", "world_entitlement_not_found", "world_entitlement_order_conflict", "world_entitlement_already_active",
]);

/** One psql result as {ok, value, error}: `value` is the JSON the RPC returned, `error` the error token or raw text. */
export function parseOutcome({ out, err }) {
  const m = /ERROR:\s+(.*)/.exec(err ?? "");
  if (m) return { ok: false, value: null, error: m[1].trim() };
  const line = (out ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  if (!line) return { ok: false, value: null, error: `no output: ${(err ?? "").trim()}` };
  try {
    return { ok: true, value: JSON.parse(line), error: null };
  } catch {
    return { ok: false, value: null, error: `unparsable output: ${line}` };
  }
}

/** The seeded schedule of one iteration: scenario order, release delays, which grant source, how the revoke is named. */
export function planIteration(rng) {
  const order = [...SCENARIOS];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return {
    order,
    releaseDelayMs: Math.floor(rng() * 15),
    staggerMs: Math.floor(rng() * 3),
    reasons: rng() < 0.5 ? ["refunded", "takedown"] : ["takedown", "revoked"],
    byOrder: rng() < 0.5,
  };
}

const refusalViolations = (outcomes) => outcomes
  .filter((o) => !o.ok && !KNOWN_REFUSALS.has(o.error))
  .map((o) => ({ invariant: "ERR", detail: `refusal is not a known token: ${o.error}` }));

/** obs = {revoke, mount, blocked, mountRows, entitlementState} */
export function checkMountVsRevoke(obs) {
  const v = refusalViolations([obs.revoke, obs.mount]);
  if (!obs.revoke.ok) v.push({ invariant: "MOUNT_VS_REVOKE", detail: `the revoke failed ${obs.revoke.error}` });
  else if (obs.revoke.value?.revoked !== 1) v.push({ invariant: "MOUNT_VS_REVOKE", detail: `the revoke changed ${obs.revoke.value?.revoked} entitlement(s)` });
  if (obs.blocked && (obs.mount.ok || obs.mount.error !== "world_entitlement_inactive")) {
    v.push({ invariant: "MOUNT_VS_REVOKE", detail: `a mount that waited on the revoke answered ${obs.mount.ok ? "ok" : obs.mount.error}` });
  }
  if (obs.mountRows !== 0) v.push({ invariant: "MOUNT_VS_REVOKE", detail: `${obs.mountRows} mount row(s) stand on the refunded entitlement` });
  if (obs.entitlementState !== "refunded") v.push({ invariant: "MOUNT_VS_REVOKE", detail: `the entitlement is ${obs.entitlementState}, not refunded` });
  return v;
}

/** obs = {mount, revoke, blocked, mountRows, entitlementState} */
export function checkRevokeVsMount(obs) {
  const v = refusalViolations([obs.mount, obs.revoke]);
  if (!obs.mount.ok) v.push({ invariant: "REVOKE_VS_MOUNT", detail: `the mount that came first was refused ${obs.mount.error}` });
  if (!obs.revoke.ok) v.push({ invariant: "REVOKE_VS_MOUNT", detail: `the revoke failed ${obs.revoke.error}` });
  else if (obs.revoke.value?.revoked !== 1 || obs.revoke.value?.mountsRemoved !== 1) {
    v.push({ invariant: "REVOKE_VS_MOUNT", detail: `the revoke changed ${obs.revoke.value?.revoked} and removed ${obs.revoke.value?.mountsRemoved} mount(s), expected 1 and 1` });
  }
  if (obs.mountRows !== 0) v.push({ invariant: "REVOKE_VS_MOUNT", detail: `${obs.mountRows} mount row(s) stand on the refunded entitlement` });
  if (obs.entitlementState !== "refunded") v.push({ invariant: "REVOKE_VS_MOUNT", detail: `the entitlement is ${obs.entitlementState}, not refunded` });
  return v;
}

/** obs = {first, second, firstReason, blocked, entitlementState, mountRows} */
export function checkTwoRevokes(obs) {
  const v = refusalViolations([obs.first, obs.second]);
  if (!obs.first.ok || !obs.second.ok) return [...v, { invariant: "TWO_REVOKES", detail: `a revoke failed (${obs.first.error ?? "ok"} / ${obs.second.error ?? "ok"})` }];
  const changed = (obs.first.value?.revoked ?? 0) + (obs.second.value?.revoked ?? 0);
  if (changed !== 1) v.push({ invariant: "TWO_REVOKES", detail: `two revokes changed ${changed} entitlement(s) in total, expected exactly 1` });
  if (obs.entitlementState !== obs.firstReason) v.push({ invariant: "TWO_REVOKES", detail: `the entitlement ends ${obs.entitlementState}, the first reason was ${obs.firstReason}` });
  if (obs.mountRows !== 0) v.push({ invariant: "TWO_REVOKES", detail: `${obs.mountRows} mount row(s) remain` });
  return v;
}

/** obs = {reads: [{startedAt, state}], committedAt} (times in ms on one clock; reads in the order the reader issued them) */
export function checkReadAfterCommit(obs) {
  const v = [];
  const late = obs.reads.filter((r) => r.startedAt > obs.committedAt);
  if (late.length === 0) v.push({ invariant: "READ_AFTER_COMMIT", detail: "no read started after the commit was acknowledged: the schedule proved nothing" });
  for (const r of late) {
    if (r.state !== "none") v.push({ invariant: "READ_AFTER_COMMIT", detail: `a read that started ${Math.round(r.startedAt - obs.committedAt)} ms after the commit answered ${r.state}` });
  }
  let seenGone = false;
  for (const r of obs.reads) {
    if (r.state === "none" || r.state === "ended") seenGone = true;
    else if (seenGone && r.state === "active") v.push({ invariant: "READ_AFTER_COMMIT", detail: "a read answered active after an earlier read answered none" });
  }
  const unknown = obs.reads.filter((r) => !["active", "none", "ended"].includes(r.state));
  for (const r of unknown) v.push({ invariant: "ERR", detail: `a read answered ${r.state}` });
  return v;
}

/** obs = {first, second, blocked, rows} */
export function checkGrantReplay(obs) {
  const v = refusalViolations([obs.first, obs.second]);
  if (!obs.first.ok) v.push({ invariant: "GRANT_REPLAY", detail: `the first grant failed ${obs.first.error}` });
  if (!obs.second.ok) v.push({ invariant: "GRANT_REPLAY", detail: `the second grant failed ${obs.second.error}` });
  if (obs.first.ok && obs.second.ok) {
    if (obs.first.value?.created !== true || obs.second.value?.created !== false) {
      v.push({ invariant: "GRANT_REPLAY", detail: `created ${obs.first.value?.created} then ${obs.second.value?.created}, expected true then false` });
    }
    if (obs.first.value?.entitlementId !== obs.second.value?.entitlementId) v.push({ invariant: "GRANT_REPLAY", detail: "the two grants answered different entitlements" });
  }
  if (obs.rows !== 1) v.push({ invariant: "GRANT_REPLAY", detail: `${obs.rows} entitlement row(s) for one order, expected 1` });
  return v;
}

/**
 * obs = {mount, read, otherMountRows, reached, probes} (reached: the other workspace's mount waited on this workspace's locked row)
 * probes = {unmount, mountRowsAfter, lists: {mounts, entitlements}, ownIds: {entitlementId, mountId}, foreign: {entitlementId, mountId},
 *           revokeById, revokeByOrder, foreignState, ownState}
 */
export function checkCrossTenant(obs) {
  const v = refusalViolations([obs.mount, ...(obs.probes ? [obs.probes.revokeById] : [])]);
  const p = obs.probes;
  if (p) {
    const X = (detail) => v.push({ invariant: "CROSS_TENANT", detail });
    if (!p.unmount.ok || p.unmount.value?.removed !== 0) X(`another workspace's unmount answered ${p.unmount.ok ? `removed ${p.unmount.value?.removed}` : p.unmount.error}`);
    if (p.mountRowsAfter !== 1) X(`${p.mountRowsAfter} mount row(s) of this workspace's entitlement stand after another workspace's unmount, expected 1`);
    const listed = (r, key, id) => (r.ok && Array.isArray(r.value) ? r.value.some((x) => x?.[key] === id) : null);
    for (const [name, r, key, own, foreign] of [
      ["mounts", p.lists.mounts, "mountId", p.ownIds.mountId, p.foreign.mountId],
      ["entitlements", p.lists.entitlements, "entitlementId", p.ownIds.entitlementId, p.foreign.entitlementId],
    ]) {
      if (listed(r, key, own) === null) X(`another workspace's ${name} list failed: ${r.error ?? "not an array"}`);
      else {
        if (listed(r, key, foreign)) X(`another workspace's ${name} list shows this workspace's row`);
        if (!listed(r, key, own)) X(`another workspace's ${name} list does not show its own row: the probe proved nothing`);
      }
    }
    if (p.revokeById.ok || p.revokeById.error !== "world_entitlement_not_found") X(`another workspace's revoke by id answered ${p.revokeById.ok ? "ok" : p.revokeById.error}`);
    if (!p.revokeByOrder.ok || p.revokeByOrder.value?.revoked !== 1) X(`another workspace's revoke by the shared order answered ${p.revokeByOrder.ok ? `revoked ${p.revokeByOrder.value?.revoked}` : p.revokeByOrder.error}, expected its own entitlement only (revoked 1)`);
    if (p.foreignState !== "active") X(`this workspace's entitlement is ${p.foreignState} after another workspace's revokes, expected active`);
    if (p.ownState !== "revoked") X(`the other workspace's own entitlement is ${p.ownState} after its revoke by order, expected revoked`);
  }
  if (obs.reached) v.push({ invariant: "CROSS_TENANT", detail: "another workspace's mount waited on this workspace's entitlement row: it reached a row that is not its own" });
  if (obs.mount.ok || obs.mount.error !== "world_mount_not_found") v.push({ invariant: "CROSS_TENANT", detail: `another workspace's mount answered ${obs.mount.ok ? "ok" : obs.mount.error}` });
  if (!obs.read.ok || obs.read.value?.state !== "none") v.push({ invariant: "CROSS_TENANT", detail: `another workspace's read answered ${obs.read.ok ? obs.read.value?.state : obs.read.error}` });
  if (obs.otherMountRows !== 0) v.push({ invariant: "CROSS_TENANT", detail: `${obs.otherMountRows} mount row(s) appeared in the other workspace` });
  return v;
}

/** obs = {takedown, mount, blocked, takenDown, mountsOfListing} */
export function checkTakedown(obs) {
  const v = refusalViolations([obs.takedown, obs.mount]);
  if (!obs.takedown.ok) v.push({ invariant: "TAKEDOWN", detail: `the takedown failed ${obs.takedown.error}` });
  else if (obs.takedown.value?.revoked !== 2) v.push({ invariant: "TAKEDOWN", detail: `the takedown changed ${obs.takedown.value?.revoked} entitlement(s), expected 2` });
  if (obs.blocked && (obs.mount.ok || obs.mount.error !== "world_entitlement_inactive")) {
    v.push({ invariant: "TAKEDOWN", detail: `a mount that waited on the takedown answered ${obs.mount.ok ? "ok" : obs.mount.error}` });
  }
  if (obs.takenDown !== 2) v.push({ invariant: "TAKEDOWN", detail: `${obs.takenDown} entitlement(s) of the listing are in state takedown, expected 2` });
  if (obs.mountsOfListing !== 0) v.push({ invariant: "TAKEDOWN", detail: `${obs.mountsOfListing} mount(s) of the taken-down listing remain` });
  return v;
}

/** obs = {onNonActive, crossed, doubleActive} (counts) */
export function checkStanding(obs) {
  const v = [];
  if (obs.onNonActive !== 0) v.push({ invariant: "STANDING", detail: `${obs.onNonActive} mount(s) stand on a non-active entitlement` });
  if (obs.crossed !== 0) v.push({ invariant: "STANDING", detail: `${obs.crossed} mount(s) sit in another workspace or listing than their entitlement's` });
  if (obs.doubleActive !== 0) v.push({ invariant: "STANDING", detail: `${obs.doubleActive} (workspace, listing) pair(s) hold more than one active entitlement` });
  return v;
}

/** One persistent psql session; statements run one at a time, errors come back as text. */
class Session {
  constructor(psql, host, port, id) {
    this.id = id; this.dead = null; this.n = 0; this.out = ""; this.err = ""; this.waiter = null; this.tail = Promise.resolve();
    this.child = spawn(psql, ["-X", "-qAt", "-h", host, "-p", String(port), "-U", "postgres", "-d", "postgres", "-v", "VERBOSITY=terse"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, PGCONNECT_TIMEOUT: "5", PGOPTIONS: "-c lc_messages=C" } });
    this.child.stdout.on("data", (c) => { this.out += c; this.settle(); });
    this.child.stderr.on("data", (c) => { this.err += c; this.settle(); });
    this.child.on("error", (e) => { this.dead = e; this.waiter?.reject(e); });
    this.child.on("exit", (code) => { this.dead ??= new Error(`psql session ${id} exited ${code}: ${this.err.trim()}`); this.waiter?.reject(this.dead); });
  }
  settle() {
    const w = this.waiter;
    if (!w) return;
    const cut = (buf) => { const i = buf.indexOf(w.tag); const e = i < 0 ? -1 : buf.indexOf("\n", i); return e < 0 ? null : [buf.slice(0, i).trim(), buf.slice(e + 1)]; };
    const o = cut(this.out), e = cut(this.err);
    if (!o || !e) return;
    this.out = o[1]; this.err = e[1]; this.waiter = null;
    w.resolve({ out: o[0], err: e[0] });
  }
  run(sql) {
    const next = this.tail.then(() => new Promise((resolveRun, reject) => {
      if (this.dead) return reject(this.dead);
      const tag = `@@E${this.id}-${++this.n}@@`;
      this.waiter = { tag, resolve: resolveRun, reject };
      this.child.stdin.write(`${sql}\n\\echo ${tag}\n\\warn ${tag}\n`);
    }));
    this.tail = next.catch(() => {});
    return next;
  }
  close() { this.child.stdin.end(); }
}

const q = (v) => (v == null ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const hex = (rng, n) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failOn = (what, r) => { if (/^(ERROR|FATAL)/m.test(r.err)) throw new Error(`${what}: ${r.err.trim()}`); return r.out.trim(); };

const grantSql = (ws, listing, source = "free", order = null) => `select public.grant_foundation_world_entitlement(${q(ws)}, ${q(listing)}, 'release-race', 'CC0-1.0', ${q(source)}, ${q(order)}, 'pinned', false, null);`;
const revokeSql = (ws, id, state) => `select public.revoke_foundation_world_entitlement(${q(ws)}, ${q(id)}::uuid, null, ${q(state)});`;
const mountSql = (ws, id) => `select public.mount_foundation_world(${q(ws)}, ${q(id)}::uuid);`;
const readSql = (ws, ref) => `select public.read_foundation_world_mount(${q(ws)}, ${q(ref)});`;
const takedownSql = (listing) => `select public.takedown_foundation_world_listing(${q(listing)});`;
const count = (sql) => `select count(*) from (${sql}) x;`;

async function waitBlocked(obs, pid, timeoutMs = 2000, event = null) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const r = await obs.run(`select coalesce(wait_event_type, '') || '/' || coalesce(wait_event, '') from pg_stat_activity where pid = ${pid};`);
    const [type, name] = r.out.trim().split("/");
    if (type === "Lock" && (event === null || name === event)) return true;
    await sleep(2);
  }
  return false;
}

/** An entitlement of this run, made by the observer (a free grant by default), optionally mounted; returns its ids. */
async function seeded(obs, ctx, ids, { mount = false, ws = ctx.ws1, listing = `r${hex(ids, 12)}`, source = "free", order = null } = {}) {
  const granted = parseOutcome(await obs.run(grantSql(ws, listing, source, order)));
  if (!granted.ok) throw new Error(`seed grant: ${granted.error}`);
  const out = { listing, id: granted.value.entitlementId, ws, ref: null, mountId: null };
  if (mount) {
    const mounted = parseOutcome(await obs.run(mountSql(ws, out.id)));
    if (!mounted.ok) throw new Error(`seed mount: ${mounted.error}`);
    out.ref = mounted.value.mountedCollectionRef;
    out.mountId = mounted.value.mountId;
  }
  return out;
}
const mountRowsOf = async (obs, id) => Number(failOn("mount rows", await obs.run(`select count(*) from public.foundation_world_mounts where entitlement_id = ${q(id)}::uuid;`)));
const stateOf = async (obs, id) => failOn("state", await obs.run(`select state from public.foundation_world_entitlements where entitlement_id = ${q(id)}::uuid;`));

async function standing(obs, ctx) {
  const ws = `(${q(ctx.ws1)}, ${q(ctx.ws2)})`;
  const r = failOn("standing", await obs.run(`select
    (select count(*) from public.foundation_world_mounts m join public.foundation_world_entitlements e on e.entitlement_id = m.entitlement_id
       where m.workspace_key in ${ws} and e.state <> 'active') || '|' ||
    (select count(*) from public.foundation_world_mounts m join public.foundation_world_entitlements e on e.entitlement_id = m.entitlement_id
       where m.workspace_key in ${ws} and (e.workspace_key <> m.workspace_key or e.listing_id <> m.listing_id or e.release_id <> m.release_id)) || '|' ||
    (select count(*) from (select 1 from public.foundation_world_entitlements where workspace_key in ${ws} and state = 'active'
       group by workspace_key, listing_id having count(*) > 1) d);`));
  const [onNonActive, crossed, doubleActive] = r.split("|").map(Number);
  return checkStanding({ onNonActive, crossed, doubleActive });
}

async function scenario(kind, plan, s, ctx, ids) {
  const [a, b, obs] = s;
  const [firstReason, secondReason] = plan.reasons;
  if (kind === "MOUNT_VS_REVOKE") {
    const e = await seeded(obs, ctx, ids);
    const revoke = parseOutcome(await a.run(`begin; ${revokeSql(e.ws, e.id, "refunded")}`));
    const pending = b.run(mountSql(e.ws, e.id));
    const blocked = await waitBlocked(obs, b.pid);
    await sleep(plan.releaseDelayMs);
    failOn("revoke commit", await a.run(revoke.ok ? "commit;" : "rollback;"));
    const mount = parseOutcome(await pending);
    return { blocked, violations: checkMountVsRevoke({ revoke, mount, blocked, mountRows: await mountRowsOf(obs, e.id), entitlementState: await stateOf(obs, e.id) }) };
  }
  if (kind === "REVOKE_VS_MOUNT") {
    const e = await seeded(obs, ctx, ids);
    const mount = parseOutcome(await a.run(`begin; ${mountSql(e.ws, e.id)}`));
    const pending = b.run(revokeSql(e.ws, e.id, "refunded"));
    const blocked = await waitBlocked(obs, b.pid);
    await sleep(plan.releaseDelayMs);
    failOn("mount commit", await a.run(mount.ok ? "commit;" : "rollback;"));
    const revoke = parseOutcome(await pending);
    return { blocked, violations: checkRevokeVsMount({ mount, revoke, blocked, mountRows: await mountRowsOf(obs, e.id), entitlementState: await stateOf(obs, e.id) }) };
  }
  if (kind === "TWO_REVOKES") {
    const e = await seeded(obs, ctx, ids, { mount: true });
    const first = parseOutcome(await a.run(`begin; ${revokeSql(e.ws, e.id, firstReason)}`));
    const pending = b.run(revokeSql(e.ws, e.id, secondReason));
    const blocked = await waitBlocked(obs, b.pid);
    await sleep(plan.releaseDelayMs);
    failOn("first revoke commit", await a.run(first.ok ? "commit;" : "rollback;"));
    const second = parseOutcome(await pending);
    return { blocked, violations: checkTwoRevokes({ first, second, firstReason, blocked, entitlementState: await stateOf(obs, e.id), mountRows: await mountRowsOf(obs, e.id) }) };
  }
  if (kind === "READ_AFTER_COMMIT") {
    const e = await seeded(obs, ctx, ids, { mount: true });
    const revoke = parseOutcome(await a.run(`begin; ${revokeSql(e.ws, e.id, firstReason)}`));
    const reads = [];
    let stop = false;
    const reader = (async () => {
      while (!stop) {
        const startedAt = performance.now();
        const r = parseOutcome(await b.run(readSql(e.ws, e.ref)));
        reads.push({ startedAt, state: r.ok ? r.value?.state : r.error });
      }
    })();
    await sleep(plan.releaseDelayMs + 3);
    failOn("revoke commit", await a.run(revoke.ok ? "commit;" : "rollback;"));
    const committedAt = performance.now();
    // Give the reader time to issue reads after the acknowledged commit (a loaded machine is slow); proving nothing is a violation.
    while (reads.filter((r) => r.startedAt > committedAt).length < 3 && performance.now() - committedAt < 15000) await sleep(2);
    stop = true;
    await reader;
    const violations = revoke.ok ? checkReadAfterCommit({ reads, committedAt }) : [{ invariant: "READ_AFTER_COMMIT", detail: `the revoke failed ${revoke.error}` }];
    return { blocked: false, violations };
  }
  if (kind === "GRANT_REPLAY") {
    const listing = `r${hex(ids, 12)}`;
    const order = `order-${hex(ids, 14)}`;
    const first = parseOutcome(await a.run(`begin; ${grantSql(ctx.ws1, listing, "purchase", order)}`));
    const pending = b.run(grantSql(ctx.ws1, listing, "purchase", order));
    const blocked = await waitBlocked(obs, b.pid, 2000, "advisory");
    await sleep(plan.releaseDelayMs);
    failOn("grant commit", await a.run(first.ok ? "commit;" : "rollback;"));
    const second = parseOutcome(await pending);
    const rows = Number(failOn("rows", await obs.run(`select count(*) from public.foundation_world_entitlements where order_ref = ${q(order)};`)));
    return { blocked, violations: checkGrantReplay({ first, second, blocked, rows }) };
  }
  if (kind === "CROSS_TENANT") {
    const order = `order-${hex(ids, 14)}`;
    const e = await seeded(obs, ctx, ids, { mount: true, source: "purchase", order });
    // The other workspace holds a mounted entitlement of its own, on the same order reference (a different listing: one order, one listing).
    const own = await seeded(obs, ctx, ids, { ws: ctx.ws2, mount: true, source: "purchase", order });
    const probes = {
      unmount: parseOutcome(await b.run(`select public.unmount_foundation_world(${q(ctx.ws2)}, ${q(e.mountId)}::uuid);`)),
      mountRowsAfter: await mountRowsOf(obs, e.id),
      lists: {
        mounts: parseOutcome(await b.run(`select public.list_foundation_world_mounts(${q(ctx.ws2)});`)),
        entitlements: parseOutcome(await b.run(`select public.list_foundation_world_entitlements(${q(ctx.ws2)});`)),
      },
      ownIds: { entitlementId: own.id, mountId: own.mountId },
      foreign: { entitlementId: e.id, mountId: e.mountId },
      revokeById: parseOutcome(await b.run(revokeSql(ctx.ws2, e.id, "revoked"))),
      revokeByOrder: parseOutcome(await b.run(`select public.revoke_foundation_world_entitlement(${q(ctx.ws2)}, null, ${q(order)}, 'revoked');`)),
    };
    probes.foreignState = await stateOf(obs, e.id);
    probes.ownState = await stateOf(obs, own.id);
    await a.run(`begin; ${revokeSql(e.ws, e.id, firstReason)}`);
    // The revoke now holds the entitlement in an open transaction. Another workspace's mount must be answered without touching that row;
    // one that waits on it reached a row that is not its own (a mutant must fail here, not hang the harness).
    const mountPending = b.run(mountSql(ctx.ws2, e.id));
    const early = await Promise.race([mountPending, sleep(3000).then(() => null)]);
    const reached = early === null;
    let read = null;
    if (!reached) read = parseOutcome(await b.run(readSql(ctx.ws2, e.ref)));
    failOn("revoke commit", await a.run("commit;"));
    const mount = parseOutcome(reached ? await mountPending : early);
    if (reached) read = parseOutcome(await b.run(readSql(ctx.ws2, e.ref)));
    const otherMountRows = Number(failOn("other rows", await obs.run(`select count(*) from public.foundation_world_mounts where workspace_key = ${q(ctx.ws2)} and entitlement_id = ${q(e.id)}::uuid;`)));
    return { blocked: false, violations: checkCrossTenant({ mount, read, otherMountRows, reached, probes }) };
  }
  // TAKEDOWN: one listing held by both workspaces, both mounted.
  const listing = `r${hex(ids, 12)}`;
  const one = await seeded(obs, ctx, ids, { ws: ctx.ws1, listing, mount: true });
  await seeded(obs, ctx, ids, { ws: ctx.ws2, listing, mount: true });
  const takedown = parseOutcome(await a.run(`begin; ${takedownSql(listing)}`));
  const pending = b.run(mountSql(one.ws, one.id));
  const blocked = await waitBlocked(obs, b.pid);
  await sleep(plan.releaseDelayMs);
  failOn("takedown commit", await a.run(takedown.ok ? "commit;" : "rollback;"));
  const mount = parseOutcome(await pending);
  const takenDown = Number(failOn("taken down", await obs.run(`select count(*) from public.foundation_world_entitlements where listing_id = ${q(listing)} and state = 'takedown';`)));
  const mountsOfListing = Number(failOn("mounts of listing", await obs.run(`select count(*) from public.foundation_world_mounts where listing_id = ${q(listing)};`)));
  return { blocked, violations: checkTakedown({ takedown, mount, blocked, takenDown, mountsOfListing }) };
}

export async function main(env = process.env) {
  const port = Number(env.RACE_PORT ?? 55439);
  const { host } = validateEnvironment(env, dsnFor(port));
  const seed = Number(env.RACE_SEED ?? Math.floor(Math.random() * 2 ** 31));
  const iterations = Number(env.RACE_ITERATIONS ?? 1000);
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 20000) throw new Error("RACE_ITERATIONS must be 1..20000");
  const receiptDir = resolve(env.RACE_RECEIPT_DIR ?? join(tmpdir(), "tavonel-race-receipts"));
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  if (fold(receiptDir) === fold(REPO_ROOT) || fold(receiptDir).startsWith(fold(REPO_ROOT) + sep)) throw new Error(`refused: receipt directory ${receiptDir} is inside the repository`);
  const psql = env.PSQL_BIN || (process.platform === "win32" ? "C:/Program Files/PostgreSQL/17/bin/psql.exe" : "psql");
  process.stdout.write(`seed ${seed} iterations ${iterations} (RACE_SEED=${seed} reproduces the schedule, not the interleaving)\n`);

  const sessions = [0, 1, 2].map((i) => new Session(psql, host, port, i));
  const rng = mulberry32(seed);
  // Identifiers come from their own stream, so re-running a seed on the same cluster does not collide with committed rows.
  const ids = mulberry32(randomInt(2 ** 31));
  const log = [];
  const counts = Object.fromEntries(SCENARIOS.map((k) => [k, { runs: 0, blocked: 0 }]));
  let failure = null, done = 0;
  try {
    for (const s of sessions) {
      const r = await s.run(`${s.id < 2 ? "set role service_role; " : ""}select pg_backend_pid();`);
      s.pid = Number(failOn("session", r).split(/\r?\n/).pop());
    }
    const obs = sessions[2];
    const version = failOn("version", await obs.run("show server_version;"));
    if (!/^17\./.test(version)) throw new Error(`expected PostgreSQL 17, got ${version}`);
    // Two persons, each made through the signup trigger (personal workspace, active owner).
    const person = async () => {
      const user = `b7e1${hex(ids, 4)}-${hex(ids, 4)}-4${hex(ids, 3)}-8${hex(ids, 3)}-${hex(ids, 12)}`;
      failOn("seed user", await obs.run(`insert into auth.users (id) values (${q(user)}) on conflict do nothing;`));
      const ws = failOn("workspace", await obs.run(`select workspace_key from public.foundation_workspace_members where user_id = ${q(user)}::uuid and state = 'active' limit 1;`));
      if (!/^pilot-/.test(ws)) throw new Error(`no workspace for the seeded user (${ws || "empty"})`);
      return ws;
    };
    const ctx = { ws1: await person(), ws2: await person() };
    for (let n = 0; n < iterations; n += 1) {
      const plan = planIteration(rng);
      const entry = { n, order: plan.order, results: {} };
      for (const kind of plan.order) {
        const r = await scenario(kind, plan, sessions, ctx, ids);
        const standingViolations = await standing(obs, ctx);
        const violations = [...r.violations, ...standingViolations];
        counts[kind].runs += 1; if (r.blocked) counts[kind].blocked += 1;
        entry.results[kind] = { blocked: r.blocked, violations };
        if (violations.length) { failure = { iteration: n, scenario: kind, violations }; break; }
      }
      log.push(JSON.stringify(entry));
      done += 1;
      if (failure) break;
    }
    const receipt = {
      schema: "tavonel.world_entitlement_race_receipt.v1", status: failure ? "FAIL" : "PASS", seed, iterationsRequested: iterations, iterationsCompleted: done,
      postgresVersion: version, invariants: INVARIANTS, scenarios: counts, failure,
      notCovered: ["PostgREST transport", "TypeScript wrappers and routes", "multi-instance clocks", "pgvector (shimmed)", "the hosted rehearsal's own run"],
    };
    mkdirSync(receiptDir, { recursive: true });
    const logText = log.join("\n") + "\n";
    receipt.logSha256 = createHash("sha256").update(logText).digest("hex");
    const stem = join(receiptDir, `world-entitlement-race-seed${seed}`);
    writeFileSync(`${stem}.log`, logText);
    writeFileSync(`${stem}.json`, JSON.stringify(receipt, null, 2));
    process.stdout.write(`${receipt.status} ${done}/${iterations} iterations; blocked ${SCENARIOS.map((k) => `${k} ${counts[k].blocked}/${counts[k].runs}`).join(", ")}; receipt ${stem}.json\n`);
    if (failure) process.stdout.write(`FAILED at iteration ${failure.iteration} seed ${seed}: ${JSON.stringify(failure)}\n`);
    return failure ? 1 : 0;
  } finally {
    for (const s of sessions) s.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (error) => { process.stderr.write(`${error.message}\n`); process.exit(2); });
}
