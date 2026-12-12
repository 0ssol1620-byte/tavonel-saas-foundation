/** Privacy-minimal product interaction telemetry. Details are enumerated UI states only: no ids,
 * filenames, prompts, source text, IPs or user-provided strings ever leave through this module. */

/*
  §40's funnel is landing → Explore → evidence → pricing → start → sign in → first file → compile
  → review → activate → Ask → export/API/MCP → paid, and every name below belongs to one of those
  hops. `lib/funnel-events.test.ts` reads `app` and `components` and fails on a name with no call
  site, because the rule this file already stated -- a name with no caller is a funnel column that
  is always zero, which reads as a broken step rather than as an unbuilt one -- was true of four
  of them and nothing was checking.

  Removed for that reason, not deprecated: `offer_selected` (the pricing cards fire
  `pricing_plan_viewed` and `pricing_start_clicked`; nothing ever fired this),
  `film_stage_selected`, `world_lens_selected` and `workspace_command_used`. None of the three
  controls they name -- a film stage rail, a World lens selector, a command palette -- exists in
  this deployment, and none of the three is a §40 hop. If one is built, the name comes back in
  the same commit as its call site, which is now the only way the suite will accept it.

  `offer_selected` also survived the `be17e00` merge on the other side and was dropped again here
  rather than by accident: that commit added `generate_lead` with a caller and left
  `offer_selected` exactly as it was, with none.
*/
export type FunnelEvent =
  /*
    The lead hop, from the consent-gated marketing measurement merged in `be17e00`. It fires from
    `components/contact-form.tsx` on a sales or partnership enquiry that passed the honeypot and
    timing checks, which is a real control, so it stays.
  */
  | "generate_lead"
  | "login_reached_with_intent"
  /*
    `login_reached_with_intent` counts arriving at the sign-in page. Without this, the funnel has
    no closing half for that hop, and a Google OAuth round trip that silently fails is reported as
    a reader who changed their mind. It fires on the one point in `app/auth/callback/page.tsx`
    where the session and the access bootstrap have both succeeded -- not on the callback mounting,
    which happens for every failure phase too.
  */
  | "signed_in"
  /*
    The email door, once the auth service has accepted the address. It is a hop of its own because
    the two doors fail differently: a Google round trip that never returns is `signed_in`'s
    absence, while an email that never arrives is a link the reader was told to expect. Counting
    both with one name would hide the second, which is the one this deployment cannot see. The name
    carries no address and no identity: `lib/recipe-intent.test.ts` refuses account detail in any
    `trackFunnel` call, and this one is a hop, not a person.
  */
  | "login_link_sent"
  | "checkout_opened"
  | "checkout_completed"
  | "cta_clicked"
  | "source_filter_changed"
  /*
    The §32 names, added only where a real control in this lane fires them.

    The blueprint lists twenty. The seven below are the ones the conversion surfaces own a
    control for; the Explore and Workspace names follow, and were added when those two surfaces
    got their control instrumented.
  */
  | "hero_explore_clicked"
  | "hero_start_clicked"
  | "pricing_plan_viewed"
  | "pricing_start_clicked"
  /*
    Masterplan §0-2 #2: the pre-payment file check on /pricing, one name per outcome. It fires
    from `components/source-fit-check.tsx` once every chosen file has been read in the browser,
    and carries only the ceiling the first refusal missed (`code`: size, pages, format, other)
    and how many files are in that group (`sources`). A reader who checks nothing fires neither,
    so the pair reads as "buyers do check" rather than "buyers do not miss the ceiling".
  */
  | "preflight_confirmed"
  | "preflight_rejected"
  | "source_category_viewed"
  | "developer_mcp_started"
  | "developer_api_started"
  /*
    §26 Explore and Workspace. Every one of these fires from a control that already existed --
    the act rail, the object selection funnel, the evidence openers, the Ask bar, the end CTA,
    the upload and connector paths, the compile request, the candidate transition, the promote
    button, the grounded Ask and the Use-with-AI disclosure.

    `workspace_ai_connect_opened` is the one worth naming: there is no connect dialog in this
    deployment. It fires when the reader opens the Use with AI guide, which is the only MCP/API
    intent signal the workspace actually has. An event named for a screen that does not exist
    would be a funnel step measuring nothing.
  */
  | "explore_entered"
  | "explore_object_selected"
  | "explore_evidence_opened"
  | "explore_change_opened"
  | "explore_ask_used"
  | "explore_to_signup"
  /*
    The hop from the proof to the plans: a click on the Pricing link in the /explore header, or on
    the Pricing sentence that closes the page. `cta` is header or end. The link carries no
    `checkout` or `offer` parameter, so this counts a reader going to read the plans.
  */
  | "explore_to_pricing"
  /*
    The hop from /world to the proof: a click on the claim panel's link to the passage the claim was
    read from. `from` is claim and the record is not sent -- only two records have a passage, and
    the name already says where the reader was. Nothing fires on render.
  */
  | "world_to_explore"
  /*
    §8-7's outcome for the Guided Proof Journey: the fourth of its four steps was reached in this
    page session, without an account. It fires from `components/explore/explore-stage.tsx` once
    the stage has marked all four, and carries nothing -- the four hops it is made of are already
    counted by the openers they share with the rail, so this is a completion, never a fifth copy
    of a step. A journey left at step three is the absence of this event, which is what makes the
    column readable at all.
  */
  | "explore_proof_completed"
  /*
    The 3-minute experience's own start and finish, one each per page session
    (`trackExploreProgress` in `components/explore/explore-stage.tsx`).

    `explore_start` is the first deliberate action on the stage -- an act change, an object
    selection or the Ask command -- and never the page load, which is `explore_entered` (a deep link
    fires that too). Its only detail is `from`: act, object or ask. `explore_complete` is the final
    act (the last of `EXPLORE_ACTS`) being opened by the reader, not restored from a link; it carries
    nothing. It is a lighter finish than `explore_proof_completed`, which needs all four proof steps.
  */
  | "explore_start"
  | "explore_complete"
  | "workspace_first_source_added"
  | "workspace_compile_started"
  /*
    The compile hop is the one place §40 asks for abandonment, and a funnel that only counts the
    compiles that reached a candidate reports abandonment as silence. It carries no detail: the
    server's `errorCode` is typed `string`, not an enumerated set, and a code that widens later
    would put an unenumerated value on the wire through the one module that promises there are
    none. The fact of the failure is the funnel step; the reason belongs in error telemetry.
  */
  | "workspace_compile_failed"
  | "workspace_candidate_ready"
  | "workspace_review_required"
  | "workspace_world_activated"
  | "workspace_first_ask"
  | "workspace_ai_connect_opened"
  /*
    D7 / §30: the Landing V2 funnel, one name per thing a reader can do on the entry pages.

    Every one of them fires from `components/landing-v2/landing-analytics.tsx`, a single
    delegated listener mounted inside the landing's `main` -- not from fifteen handlers spread
    over eight server-rendered scenes. The scenes stay server components that ship no JavaScript;
    what they expose is a `data-analytics` hook or a real `href`, and the mapping from those to
    these names lives in one file that can be read in one sitting.

    THE TWO OLD HERO NAMES ARE NOT RETIRED. `hero_explore_clicked` and `hero_start_clicked` keep
    firing from `hero-actions.tsx` on the same two clicks, because they are the funnel's oldest
    landing columns and somebody is reading them. They name a DESTINATION (Explore, access); the
    two names below name a POSITION (the filled button, the text link), which is what D8 Test 02
    swaps and what an experiment on CTA order has to be able to count.

    `world_explore_60s` is the one that does not fire from the landing: it is a dwell timer in
    `components/explore/explore-stage.tsx`, counted only while the tab is visible, because a
    minute spent on another tab is not a minute spent reading a World. `world_explore_start` is
    deliberately absent -- D7 says it is the existing `explore_entered`, and a second name for
    one hop is two columns somebody has to add together by hand forever.
  */
  | "hero_primary_click"
  | "hero_secondary_click"
  | "hero_demo_interact"
  | "proof_claim_switch"
  | "source_open"
  | "world_explore_60s"
  | "integration_open"
  | "trust_open"
  | "pricing_open"
  | "request_access_start"
  | "request_access_complete"
  | "scroll_scene_25"
  | "scroll_scene_50"
  | "scroll_scene_75"
  | "scroll_scene_100";

/*
  §15.2's product events, which the client half above cannot honestly carry.

  Everything in `FunnelEvent` fires from a control in a browser, and §15.2's rule is that a
  product event is a server state or a real consumer receipt -- "an export click is not a
  package verified". A click and the server's own record of what happened are two different
  measurements, so they are two different unions with two different sinks rather than one name
  fired from whichever side happened to notice. None of the twenty-nine names above changes
  meaning, and none of the nine below duplicates one: `workspace_compile_started` counts a
  reader pressing Compile, `compile_started` counts the server accepting the work.

  The sink is one structured line per event on the server log -- the same shape
  `app/api/csp-report/route.ts` and `app/api/paddle/webhook/route.ts` already emit, read by the
  platform's log drain. Deliberately not the web analytics collector `trackFunnel` posts to:
  consent is a browser fact (`lib/marketing-analytics.ts` reads it out of localStorage), a route
  handler has no way to ask, and a server that posted a signed-in customer's activity to an
  external collector on nobody's consent would be the exact thing §15.1 forbids. Deliberately
  not a table either: a new one needs a migration, and these events carry no identifier worth
  storing -- the cohort work in `lib/activation-cohorts.ts` reads the records the product
  already keeps instead.

  Five of §15.2's seventeen are missing on purpose, and the sixth is renamed. `content_view`,
  `sample_opened`, `recipe_start_clicked`, `auth_completed`, `recipe_resumed` and
  `preflight_confirmed` are browser facts on public pages -- the first two are already
  `explore_entered` and `explore_evidence_opened`, `auth_completed` is already `signed_in`, and
  the last three have no control in this deployment yet. `package_verified` is not observable
  here at all: `verifyExportSignature` has no route that calls it, so the server can say it
  signed a package and cannot say anyone verified one -- `export_package_signed` is what is
  actually measured, under the name of what is actually measured. `repeat_task_completed` and
  `subscription_retained` both need per-workspace history that no single request has; they are
  cohort readings, and `lib/activation-cohorts.ts` computes them as R1.
*/
export type ServerFunnelEvent =
  | "compile_started"
  | "candidate_ready"
  | "review_completed"
  | "world_activated"
  | "source_revision_applied"
  | "grounded_task_completed"
  | "external_consumer_succeeded"
  | "export_package_signed"
  | "subscription_started"
  /*
    W1-A2.1 shadow: a free-evaluation request for AI access (an API key or remote MCP consent) that
    was refused 402 with TAVONEL_TRIAL_AI_ACCESS_ENABLED off but would have been allowed with it on.
    `kind` is the operation (key_list, key_create, key_revoke, key_rotate, mcp_authorize). It counts
    demand for a behaviour that does not exist yet, so it is a would-allow, not an outcome.
  */
  | "trial_ai_access_would_allow"
  /* W1-A1 remote MCP: a token minted, a tool that ran, a call refused or failed (`tool`, `code`). */
  | "mcp_token_issued"
  | "mcp_tool_called"
  | "mcp_tool_failed";

/*
  The property allowlist -- the enforced half of the sentence at the top of this file.

  Instrumenting a signed-in workspace is where a comment stops being enough. The values that
  would be most convenient to send there are precisely the forbidden ones: the collection id, the
  filename, the question text, the reason a reviewer typed. So the keys are enumerated, the type
  rejects anything else at the call site, and `trackFunnel` drops an unlisted key at runtime
  rather than trusting that every future caller compiled against this file.

  Every key below carries an enumerated UI state or a `String(...)` of a count. None of them can
  hold a name, an identifier or anything a person typed -- which is a property of what the call
  sites pass, so `lib/funnel-events.test.ts` pins the list and this comment together.
*/
/*
  `variant` (D8) carries the experiment arm a reader was assigned -- "a", "b" or "c" and nothing
  else. It is an enumerated UI state in the strictest sense available here: the values are the
  whole of `LANDING_VARIANTS` in `lib/landing-experiments.ts`, there is no fourth arm, and the
  key is absent entirely from every event while no experiment is active. It can hold no id and
  no string a reader typed, which is the test every key on this list has to pass.
*/
/*
  `tool` and `code` (W1-A1) are enumerated the same way: `tool` is one of the remote MCP's nine
  tool names or "unknown" (remoteMcpToolLabel), and `code` is a refusal constant reduced to
  `[A-Z0-9_]` by toolFailureCode -- neither can carry an id, a question or message text.
*/
export const FUNNEL_DETAIL_KEYS = ["act", "code", "cta", "family", "filter", "from", "kind", "lifecycle", "mode", "offer", "plan", "plans", "scene", "sources", "status", "tool", "variant"] as const;
export type FunnelDetailKey = (typeof FUNNEL_DETAIL_KEYS)[number];
export type FunnelDetail = Partial<Record<FunnelDetailKey, string>>;

const ALLOWED = new Set<string>(FUNNEL_DETAIL_KEYS);

/** Exported for the test: the runtime half of the allowlist, applied to every event. */
export function allowedDetail(detail?: FunnelDetail): Record<string, string> | undefined {
  if (!detail) return undefined;
  const kept = Object.entries(detail).filter(([key, value]) => ALLOWED.has(key) && typeof value === "string");
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/*
  One structured line per server event, on the process log.

  It takes the same `FunnelDetail` the browser half takes and runs it through the same
  `allowedDetail`, so the key allowlist is one list rather than two that drift: a route that
  wants to attach a collection id, a filename or the question a customer typed finds the key
  rejected by the type and dropped at runtime, exactly as a component does.

  There is no `once` variant. Each caller fires on a server state transition that happens once
  per job, per World or per decision -- not on a poll, which is why `candidate_ready` fires from
  the worker turn that compiled the package and not from the status endpoint a browser calls
  every few seconds while it waits.

  Delivery into this deployment is at-least-once, so every caller closes the redelivery case
  with the record it already has rather than firing on a 200: the compile routes fire only when
  `enqueueCompileJob` reports `created`, the ask route skips an idempotent replay, and the
  Paddle handler skips an event the billing projection answered as a `duplicate`. A retried
  request that changed nothing is not a second start.

  One key to read carefully in the log: `plan` on a server event carries the request's
  `SessionAccessSource` -- "owner" | "paid" | "trial" | "unknown", an access tier -- and not a
  billing plan name such as Developer or Team.
*/
export function recordServerFunnel(event: ServerFunnelEvent, detail?: FunnelDetail) {
  try {
    console.info(JSON.stringify({ event, ...allowedDetail(detail) }));
  } catch { /* logging must never break an action that already succeeded */ }
}

const LOG_KEY = "tavonel.funnel-log";
const LOG_LIMIT = 50;

export function trackFunnel(event: FunnelEvent, detail?: FunnelDetail) {
  if (typeof window === "undefined") return;
  const safe = allowedDetail(detail);
  const record = { event, ...safe };
  try {
    const existing = JSON.parse(window.sessionStorage.getItem(LOG_KEY) ?? "[]") as unknown[];
    existing.push(record);
    window.sessionStorage.setItem(LOG_KEY, JSON.stringify(existing.slice(-LOG_LIMIT)));
  } catch { /* analytics must never break the user's action */ }
  /*
    P2-07 (ANALYTICS-ACTIVATION-2026-10-17 §4.4 G2, §5 step 2): no vendor call here. This used to
    call the Vercel `track()` for every name on every path, workspace included. Both collectors
    now hear this event behind the consent -- the Google relay in `components/marketing-consent.tsx`,
    the Vercel one in `components/vercel-collector.tsx` -- and send only what `marketingEventPayload`
    admits. Asking from here instead would put the consent module into every page bundle beside
    the copy the root layout already loads.
  */
  window.dispatchEvent(new CustomEvent("tavonel:funnel", { detail: record }));
}

/*
  "First" in `workspace_first_source_added` and `workspace_first_ask` is a real word, and the
  handlers those events hang off run on every source and every question. A page-session flag is
  the honest scope: it is the same span the funnel log already covers, and it needs no id to
  decide whether it has seen one before -- which is the whole reason not to key it on the
  workspace.
*/
const fired = new Set<FunnelEvent>();
export function trackFunnelOnce(event: FunnelEvent, detail?: FunnelDetail) {
  if (fired.has(event)) return;
  fired.add(event);
  trackFunnel(event, detail);
}

/*
  `trackSceneDepth` and its `scene_reached` event were deleted on 2026-09-19 (F9).

  Nothing called either of them. The landing's depth signal is the four `scroll_scene_*`
  quartiles that `components/landing-v2/landing-analytics.tsx` actually fires, and this wrapper
  was the one place in the module that named an event itself -- which is why the guard in
  `funnel-events.test.ts` had to read this file's body to see a call site at all. A declared
  event with no control is a column that will always read zero, and `film_stage_selected` was
  deleted for the same reason before it.
*/
