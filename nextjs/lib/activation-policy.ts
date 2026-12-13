/*
  Every `reason` here is public copy. It is rendered on /security and served verbatim from
  /api/status, so a reader takes it as the deployment's own statement about itself.

  Two of them used to cite an internal receipt: intake "approved after synthetic R2
  qualification", and GPU OCR "release-qualified from the recorded 2026-08-29 full-sequence
  evidence". Both records exist -- `docs/FOUNDATION_R2_SYNTHETIC_CANARY_2026-08-29.md` and
  `docs/evidence/ocr/FOUNDATION_GPU_OCR_FULL_SEQUENCE_2026-08-29.{md,json}` -- and neither is
  served by this site or publishable as it stands: between them they carry a deployment id, a
  RunPod endpoint id, an account balance, a committer's email address and the internal FOLYNTA
  name. So each citation was a dated claim the reader had no way to check, which is exactly the
  shape RESOLVED A-6 (2026-09-06) removes: link the evidence, or drop the mention rather than
  leave it standing unlinked.

  Dropping it costs nothing true. What a security page owes a reader is which controls are
  enforced right now, and those are still stated. Whether a redacted public evidence page should
  carry these receipts is a founder decision, not one this string can make on its own.

  Repair, 2026-09-06. Only the intake citation was actually dropped. The OCR one was reworded
  into "The record that qualified it is an internal release record and is not published here."
  -- the same shape A-6 removes, one step worse: it tells the reader a qualifying record exists
  and then withholds it, so it can be neither checked nor argued with, and the inverted test
  below was written narrowly enough to let it through. It is gone now rather than reworded, and
  the two enforced controls are the whole of what the string claims.
*/
export const activationPolicy = {
  /*
    BA-175. "Bucket" is a storage product, not a customer concept, and the PATH row on /security
    already says "tenant-scoped quarantine" two sections above this one. The two now use the same
    words for the same place.

    G3-003. "Customer intake is open." and "Compiling your own files is not open in this deployment
    yet." were served in the same `/api/status` payload, and resolving the contradiction required
    knowing that `customerIntake` names the storage path while `customerData` names permission to
    send files down it. Nothing about the deployment changed. The sentence now says which of the
    two it is about, in the words the `customerData` row and the header state line already use:
    intake is arranged, not switched on by a checkout.

    D-12, delegated decision 2026-11-09. With `customerData` open the sentence says what intake
    does for the reader -- upload from the workspace, into quarantine -- and no longer that it is
    arranged with us. Review PR201-R1 B3: the opening is staged (a canary of workspaces, see
    `processing-workspace-grant.ts`), so it says intake is switched on stage by stage and that the
    workspace shows whether it is open (review R2: there is no ordered list and no notification).

    ADR 0008, 2026-11-09: processing is open to every workspace (TAVONEL_PROCESSING_ROLLOUT=general),
    so the sentence says what opens it -- the owner's acceptance of the processing terms -- and no
    longer that it opens stage by stage. The workspace still shows whether it is open: the release
    row and the grant are still checked, and an unset rollout is the canary again.

    The flag stays `true` because the path is built and the routes guarding on it
    (`/api/uploads/capability`, the connector sync route) must keep refusing on the day it is set
    `false`. This row states what the path does; `customerData` states who may use it.
  */
  customerIntake: { enabled: true, reason: "Uploading your own sources opens for a workspace once its owner accepts the processing terms, and your workspace shows whether it is open. Once it is, files go to tenant-scoped quarantine storage before processing, and no other part of the deployment reads them there." },
  /*
    C-13 names the path that is actually carrying production Worker traffic.

    The private PDFium/ClamAV revision was first exercised behind IAM with the same HMAC and
    digest checks as the Worker, then the exact zero-traffic Worker version was promoted after
    its repository checks passed. The public sentence states the controls a customer can rely on
    without publishing service names, image digests or broker identifiers. Customer-data
    activation stays a separate gate; this row describes the sanitizer path, not permission to
    send customer files through it.

    It deliberately avoids the word "qualification", which the A-6 rule in
    `activation-policy.test.ts` treats as a promise of a public receipt.
  */
  cdr: { enabled: true, reason: "Sources remain isolated in tenant-scoped quarantine while they are sanitized. Downstream processing reads only the resulting immutable PDF, which is bound to its content digest." },
  ocrGpu: { enabled: true, reason: "Scanned pages are read by OCR. Extracted results remain candidates until a person explicitly activates the World." },
  candidatePromotion: { enabled: false, reason: "Activation is always an explicit human decision." },
  /*
    BA-118. This one string renders on /pricing, /security, /status, /login and /workspace, so the
    three words it used to carry -- "the founder", "the security suite" (our own CI) and "an
    approval receipt" (our own word) -- described the company's unfinished internal work on the
    page a buyer uses to judge it.

    What replaces them is the same fact in the reader's terms: this deployment does not compile
    your files yet, a finished public World is readable in full today, and intake is arranged with
    us rather than switched on by a checkout. The audit's proposed sentence ("Source intake is
    enabled per account") was not taken: there is no per-account intake flag anywhere in this
    repository -- `activationPolicy` is one deployment-wide boolean -- so it would have described
    a mechanism the code does not have.

    COPY-TRUST, 2026-09-22. BA-118's fix regressed: by this branch the string read "remains closed
    until every security precondition has current production evidence and an exact-workspace
    approval receipt", which is the internal vocabulary it had just removed, back on the same
    surfaces plus /integrations and the landing's closing scene. It is the most-rendered sentence
    on this site, and it led with a closure and cited two receipts a reader cannot open.

    Same two facts, reader first: the public World is readable in full today, and compiling your
    own sources goes through us rather than through a checkout. Nothing is offered that the gate
    does not allow -- `enabled` is still false, every route guarding on it still refuses, and the
    capability grid still prints "Closed" in the state column beside this note. The limit is
    disclosed where the customer meets it; it is not the first thing the sentence says.

    D-12, delegated decision 2026-11-09 (P2-37). The switch is on, so the sentence says what this
    deployment now does, in the reader's terms. Review PR201-R1 B3 (coordinator decision, recorded
    in the campaign ledger): the launch is staged and the workspace canary stays until after it, so
    the sentence promises no open self-serve. Review R2: there is no list, order or notification,
    so it says what happens -- signing in creates the workspace, and the workspace states whether
    it is open ("awaiting release" outside the canary, app/workspace/page.tsx). Starter is bought online
    once a workspace is open, Pro and Enterprise are arranged with us (`saleChannel` in the
    billing catalog; Pro stays "contact", CAT-D4). It is still rendered verbatim wherever the gate was stated, and
    `KO_CHROME.customerDataGate` is its literal Korean.

    ADR 0008, 2026-11-09: the workspace canary is lifted (TAVONEL_PROCESSING_ROLLOUT=general), so the
    "opening in stages" sentence is gone. What opens a workspace is its owner accepting the
    processing terms; the release row and the grant still decide, so it still says the workspace
    shows whether it is open.

    WO-REL-1 (ledger L613 item 1). "Once it is open, the Starter plan can be bought online. Pro and Enterprise are
    arranged with us rather than enabled by a plan purchase." named two plans the V22 price book retired and said one
    of them could be bought, whatever `planAvailability` answered -- false on every deployment where the V22 prices are
    unset. This string is a constant rendered on prerendered pages too, so it cannot follow the price env. It now
    names no plan and says where the answer is: /pricing renders each plan from `planAvailability`, true in both states.
  */
  customerData: { enabled: true, reason: "Signing in creates your workspace, and uploading and compiling your own sources open for it once its owner accepts the processing terms. Your workspace shows whether it is open. Once it is open, the pricing page shows for each plan whether it can be bought online or is arranged with us." },
} as const;

/*
  The customerData reason without its plan sentence. The V34 route bodies name no plan outside
  /pricing, so /capabilities, /contact and /platform print this half; every other surface prints the whole
  reason. Both stay literal (the guide quotes the whole sentence and checks it against the source);
  lib/v34/route-bodies.test.ts holds that the reason still begins with this half.
*/
export const customerDataState = "Signing in creates your workspace, and uploading and compiling your own sources open for it once its owner accepts the processing terms. Your workspace shows whether it is open.";

export type ActivationCapability = keyof typeof activationPolicy;
export function allCapabilitiesFailClosed() { return Object.values(activationPolicy).every(capability => capability.enabled === false); }
