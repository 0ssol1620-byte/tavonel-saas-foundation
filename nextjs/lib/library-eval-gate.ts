import { judgeManifest, verifyManifest, type AcceptanceInput, type AcceptanceResult } from "./library-eval-gate-core";
import type { GoldManifest } from "./library-eval-manifest";

/*
  W35-06: the public acceptance gate. It takes NO key and NO registry: whatever a caller passes beyond docs, preds, manifest
  and options is ignored, and the only keys it trusts are the owner-registered public keys in library-eval-trusted-keys.ts,
  an array that ships empty. So in this repository, today, judgeAcceptance answers BLOCKED for everything
  (`trusted_key_registry_empty`): acceptance is BLOCKED by construction until the owner registers a labeller public key.
  PASS, when it eventually happens, means "the harness criteria hold on a gold set signed by a registered labeller", not a
  repository acceptance: U50 stays open until an independent review accepts the evidence.
*/

export function verifyGoldManifest(manifest: GoldManifest): { ok: boolean; reasons: string[] } {
  return verifyManifest(manifest);
}

export function judgeAcceptance(input: AcceptanceInput): AcceptanceResult {
  return judgeManifest({ docs: input.docs, preds: input.preds, manifest: input.manifest, options: input.options });
}
