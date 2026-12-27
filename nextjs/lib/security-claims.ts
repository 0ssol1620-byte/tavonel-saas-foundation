/**
 * Security claims this site publishes on more than one surface, spelled once.
 *
 * ROUND3-P2. The training-data assurance was typed three times -- as a `/security` control row,
 * as a Landing V2 trust proof, and as the first `/contact` FAQ answer -- and the three had
 * already drifted: two said "your world" and one said "your World". Contract rule 5's own
 * reasoning applies to a claim as much as to a figure, because a second spelling of a published
 * claim is a second claim, and `PRODUCT_NOUNS` in `lib/site-navigation.ts` makes "World" the
 * capitalised product noun. So the sentence lives here and the three surfaces read it.
 *
 * English only. Korean copy is a literal translation held in the module that owns the Korean
 * surface (`lib/landing-v2-copy.ts` for the landing), which is D12's rule: a translation is not a
 * second English claim and does not belong in the canonical constant.
 *
 * What may be added here: a sentence that already appears on two or more surfaces. What may not:
 * a new claim. Wording is a founder call, so this module moves an existing sentence and never
 * writes one.
 *
 * This constant renders on the landing, /security, /company and /contact, so it is marketing copy
 * under the claims policy: the OCR provider is named by role, and the vendor's own name and terms
 * stay on /subprocessors and /privacy, which maintain them.
 *
 * 2026-12-26: both claims say whose use they cover. /subprocessors lists providers whose training terms are
 * unconfirmed, so an unscoped "your documents are not used to train" read as covering them too.
 *
 * 2026-12-25: the provider sentence uses RETENTION_SCOPE_CLAIM's ZDR scoping. ZDR is a retention
 * commitment, so this sentence never offers it as a training assurance.
 */
export const TRAINING_DATA_CLAIM = {
  label: "TAVONEL does not train on your documents",
  body: "TAVONEL does not use your documents to train shared models. Within TAVONEL, models read your sources only to compile your World. An external OCR provider reads a sanitized version of each document; direct scan OCR requests use provider ZDR where enabled. The Subprocessors page names the provider and states its terms. That statement is about use by TAVONEL; model-training terms are not confirmed for every provider listed there.",
} as const;

/**
 * The scope of the training and retention claims, in one sentence pair (2026-12-24). Read by /trust,
 * /security, /privacy and /docs/mcp. It summarises; the provider's own terms and the dated training
 * setting stay on /privacy and /subprocessors, and TRAINING_DATA_CLAIM points a reader to them.
 */
export const RETENTION_SCOPE_CLAIM =
  "TAVONEL does not use your documents to train shared models. That covers TAVONEL's own use: model-training terms are not confirmed for every provider on the Subprocessors page. Direct scan OCR requests use provider ZDR where enabled; workspace storage, backups, and user-connected AI tools follow their own retention policies.";

/**
 * What Ask does when it cannot answer, spelled once for /pricing and /compare.
 * A region stops matching on two paths: retrieval finds none that can be cited, or the lexical floor in
 * ask-relevance-gate.ts refuses it. Neither judges meaning, so this never claims that Ask does.
 */
export const ASK_DECLINE_CLAIM =
  "Ask declines when no source region matches the question. Otherwise it cites the matched regions and does not judge whether they answer it.";
