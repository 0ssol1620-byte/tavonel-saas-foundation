import { createHash } from "node:crypto";
import { questionSha256 } from "./answer-receipt-signing";
import { claimsOf, planClaims, scoreClaims, summarizeClaims, type ClaimReceipt } from "./ask-claim-verify";

/*
  J10 shadow wiring: claim-to-evidence grounding check over the model-written Ask `reader.answer`.

  TAVONEL_ASK_CLAIM_VERIFY_MODE, default off:
    off     nothing is computed: the evidence builder and the judge are never called.
    shadow  one telemetry line per reader answer: hashes, states, routes and counters, never text.
  Anything else reads as off and logs a configuration error. There is no enforcing mode: the response,
  its receipt, its signature and the idempotency cache are the same in both.

  Fail closed: only a whole quoted sentence, or a model score under the accept threshold, is ACCEPT.
  A judge that is absent, not admitted, refusing, throwing, slow or malformed leaves ESCALATE.

  NO JUDGE IS WIRED. The Ask route passes none, so nothing leaves the process. ask-claim-judge.ts
  implements one behind the Jev gateway; before the route passes it, the data-transfer policy for
  claim and evidence text and a durable spend reservation are still open. A wired judge must also run
  after the response (`after()`) and after the route's release checks.
*/

export const CLAIM_SHADOW_EVENT = "tavonel.ask_claim_shadow.v1" as const;
export const CLAIM_JUDGE_TIMEOUT_MS = 10_000;

export type ClaimJudge = Readonly<{
  /** Admission facts about the collection. Only a confirmed `false` for both admits a call. */
  private?: boolean;
  sensitive?: boolean;
  judge: (
    input: Readonly<{ question: string; claims: readonly { index: number; text: string }[]; evidence: readonly string[] }>,
    signal: AbortSignal,
  ) => Promise<{ ok: true; pUnsupported: ReadonlyMap<number, unknown> } | { ok: false }>;
  timeoutMs?: number;
}>;

export type ClaimModelStage = "NOT_CONFIGURED" | "NOTHING_PENDING" | "NOT_ADMITTED" | "ANSWERED" | "REFUSED" | "FAILED";

type Env = Readonly<Record<string, string | undefined>>;

function log(level: "info" | "error", line: Record<string, unknown>) {
  try {
    console[level](JSON.stringify(line));
  } catch { /* telemetry never changes an answer */ }
}

export function claimVerifyMode(env: Env = process.env): "off" | "shadow" {
  const raw = env.TAVONEL_ASK_CLAIM_VERIFY_MODE?.trim() ?? "";
  if (raw === "" || raw === "off") return "off";
  if (raw === "shadow") return "shadow";
  log("error", { event: "ask_claim_verify_misconfigured", code: "TAVONEL_ASK_CLAIM_VERIFY_MODE_INVALID" });
  return "off";
}

async function judgeStage(
  receipts: ClaimReceipt[], claims: readonly string[], question: string, evidence: readonly string[], judge: ClaimJudge | undefined,
): Promise<{ receipts: ClaimReceipt[]; modelStage: ClaimModelStage }> {
  const pending = receipts.filter((r) => r.state === "PENDING_MODEL");
  if (pending.length === 0) return { receipts, modelStage: "NOTHING_PENDING" };
  if (!judge) return { receipts, modelStage: "NOT_CONFIGURED" };
  const unanswered = (modelStage: ClaimModelStage) => ({ receipts: scoreClaims(receipts, new Map()), modelStage });
  if (judge.private !== false || judge.sensitive !== false) return unanswered("NOT_ADMITTED");
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error("timeout")); }, judge.timeoutMs ?? CLAIM_JUDGE_TIMEOUT_MS);
    });
    const result = await Promise.race([
      judge.judge({ question, claims: pending.map((r) => ({ index: r.index, text: claims[r.index]! })), evidence }, abort.signal),
      deadline,
    ]);
    if (result.ok !== true) return unanswered("REFUSED");
    return { receipts: scoreClaims(receipts, result.pUnsupported), modelStage: "ANSWERED" };
  } catch {
    return unanswered("FAILED"); // the error is not logged: a provider error body can echo document text
  } finally {
    clearTimeout(timer);
  }
}

/** Never rejects and returns nothing: the caller cannot serve anything differently because of it. */
export async function recordAskClaimShadow(input: {
  collectionId: string;
  question: string;
  readerStatus: string;
  answer: string;
  /** Full text of the units the reader cited. Called only in shadow mode. */
  build: () => readonly string[];
  judge?: ClaimJudge;
  env?: Env;
}): Promise<void> {
  if (claimVerifyMode(input.env) !== "shadow") return;
  try {
    const started = performance.now();
    const evidence = input.build();
    const claims = claimsOf(input.answer);
    const { receipts, modelStage } = await judgeStage(
      planClaims(input.answer, evidence), claims, input.question, evidence, input.judge,
    );
    log("info", {
      event: CLAIM_SHADOW_EVENT,
      collectionId: input.collectionId,
      questionSha256: questionSha256(input.question),
      answerSha256: createHash("sha256").update(input.answer).digest("hex"),
      readerStatus: input.readerStatus,
      evidenceCount: evidence.length,
      modelStage,
      ...summarizeClaims(receipts),
      receipts: receipts.map(({ index, claimSha256, state, route, pUnsupported }) => ({ index, claimSha256, state, route, pUnsupported })),
      durationMs: Math.round((performance.now() - started) * 100) / 100,
    });
  } catch (error) {
    // Name only: a message can quote the input.
    log("error", {
      event: "ask_claim_shadow_failed", collectionId: input.collectionId, route: "ESCALATE",
      code: error instanceof Error ? error.name : "UNKNOWN",
    });
  }
}
