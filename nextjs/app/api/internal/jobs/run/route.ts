import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { expireBlockedCompileJobs, recheckStalledCompileJobs, runCompileJobBatch } from "@/lib/compile-job-worker";
import { WORKER_MAX_DURATION_MS } from "@/lib/execution-budget";
import { recordServerFunnel } from "@/lib/funnel-events";
import { claimJob } from "@/lib/job-store";
import { runSourceImportBatch } from "@/lib/sync-worker";
import { isInternalWorkerAuthorized } from "@/lib/internal-worker-auth";
import { compileLedgerMode, compileRunLedgerConfigured, configureCompileRunLedger } from "@/lib/compile-job-run-ledger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
/*
  Must equal WORKER_MAX_DURATION_SECONDS in lib/execution-budget.ts, which derives every timeout
  Core is given from it.

  It is a literal and not that import because Next.js reads route segment config statically, out
  of the source, before any module is evaluated -- an identifier here fails the build with
  `Unknown identifier "WORKER_MAX_DURATION_SECONDS" at "maxDuration"`. The link is therefore
  enforced by a test that reads this file, which is the next best thing to a shared constant:
  "the worker route declares the same wall clock the budget is derived from" in
  lib/execution-budget.test.ts fails if either number moves alone.
*/
export const maxDuration = 60;

const HEADERS = { "Cache-Control": "no-store" };

// Turns the crank once: claim one eligible job and run one bounded batch of it.
//
// This is the execution surface for the durable queue. It is intentionally a single turn
// rather than a loop that drains the queue -- the invocation has a wall clock, and a handler
// that tries to finish a 10,000-file import is the exact design this replaced. Progress comes
// from calling it repeatedly (a scheduler, a cron, or the workspace UI while a user watches
// their import), with each call advancing one job by one batch.
//
// Authorization is a shared secret, not a user session. A worker is infrastructure: it acts
// across tenants by design, claiming whichever job is due, so it must never be reachable with
// a customer's credentials. When the secret is unset the endpoint is closed entirely rather
// than open -- an unauthenticated cross-tenant executor is the worst possible default.

async function runOneBatch(request: Request) {
  if (!isInternalWorkerAuthorized(request)) {
    return NextResponse.json({ code: "WORKER_NOT_AUTHORIZED" }, { status: 401, headers: HEADERS });
  }

  // A fresh identity per invocation. Two concurrent invocations must be distinguishable, or
  // one could report on a job the other holds.
  const workerId = `worker-sync-v3-${randomBytes(8).toString("hex")}`;

  /*
    Advance customer compiles first, because they are what someone is waiting on.

    This is the scheduled half of masterplan 6.3: the compile state machine belongs to the
    server, so something other than a browser tab has to turn it. That something is this cron,
    once a minute, whether or not anyone has the workspace open. The compile turn is bounded
    and takes its own lease, so two invocations overlapping does not compile anything twice.
  */
  const batchStartedAt = Date.now();
  // W35-08c: with TAVONEL_COMPILE_LEDGER_MODE shadow or enforce the compile worker reports to the job ledger. A wiring that is
  // missing or throws leaves it unconfigured, and the worker then compiles nothing in enforce (fail closed) and only logs in shadow.
  if (compileLedgerMode() !== "off" && !compileRunLedgerConfigured()) {
    try {
      // W35-08d: the production ledger and the workspace policy-epoch reader are registered once per cold start, before the config is built.
      const { registerProductionCompileLedger } = await import("@/lib/compile-job-ledger-production");
      registerProductionCompileLedger();
      const { buildCompileRunLedgerConfig } = await import("@/lib/compile-job-run-ledger-wiring");
      configureCompileRunLedger(await buildCompileRunLedgerConfig());
    } catch (error) {
      console.error(JSON.stringify({ event: "compile_ledger_wiring_failed", message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    }
  }
  const compiles = await runCompileJobBatch();
  // The cron is the only runner now; one line per tick makes "it is turning" observable. Counts only.
  console.log(JSON.stringify({ event: "compile_batch", turns: compiles.length,
    claimed: compiles.filter((turn) => turn.claimed).length,
    skipped: compiles.filter((turn) => turn.note === "skipped").length,
    // Starvation SLI (D0): a job is "blocked" for one tick, then leaves the window. blocked == turns
    // with claimed 0, tick after tick, while compiles sit in preflight/reading, means it is held again.
    blocked: compiles.filter((turn) => turn.note === "blocked").length,
    durationMs: Date.now() - batchStartedAt }));

  // F2: a blocker decision nobody made in seven days settles the job. The batch never sees these
  // jobs, so this tick is the only thing that ends the wait. Quiet: one count line, no pages.
  await expireBlockedCompileJobs();

  // A reading that finished after its job stalled withdraws the blocker here; the batch never sees these jobs.
  await recheckStalledCompileJobs(batchStartedAt + WORKER_MAX_DURATION_MS);

  /*
    The durable path's `candidate_ready`, fired from the turn that produced the package.

    `note === "compiled"` is a transition, not a state: the next turn over the same job reads
    `isRestingCompileState` and answers "resting", so the event fires once per job however often
    the cron runs. The status endpoint a browser polls while it waits deliberately fires nothing.
  */
  for (const turn of compiles) {
    if (turn.note === "compiled") recordServerFunnel("candidate_ready", { mode: "durable", status: turn.state });
  }

  // The lease outlives this invocation's own budget so a batch that runs long still owns its
  // job when it reports; the queue reclaims it if this invocation dies outright.
  const claimed = await claimJob(workerId, 180, ["source_import"]);
  if (!claimed.ok) return NextResponse.json({ code: claimed.code, compiles }, { status: 503, headers: HEADERS });
  if (!claimed.value) return NextResponse.json({ code: "OK", claimed: false, compiles }, { status: 200, headers: HEADERS });

  const job = claimed.value;
  const result = await runSourceImportBatch(job, workerId);

  // A failed batch is not a failed request: the worker already recorded the outcome on the
  // job, including whether it will be retried. Returning 5xx here would make a scheduler
  // treat a correctly-handled source error as an infrastructure fault.
  return NextResponse.json({
    code: "OK",
    claimed: true,
    jobId: job.jobId,
    jobType: job.jobType,
    attempt: job.attempt,
    outcome: result.ok ? result.value : { error: result.code },
    compiles,
  }, { status: 200, headers: HEADERS });
}

export const GET = runOneBatch;
export const POST = runOneBatch;
