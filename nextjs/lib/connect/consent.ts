/*
  WO-CN-00 — the Connect consent sentences (design 4.4, 5.1, 9.2, 10; threat T-12, T-13). No import at all, so the
  client panels and the Bridge's own text can use it without pulling in a Node built-in.

  Tier A copy. Fixed wording: lib/connect/consent.test.ts holds every sentence as an exact string, so changing
  one is a visible edit in a reviewed file. The tests also refuse a digit, a plan name, a token or a key-like
  string here, and refuse the words that would frame the cloud route as the lesser path.

  What the sentences must keep true:
  - the cloud route is a route, never a downgrade, and local-only is described by what it does;
  - the person's AI provider receives whatever the assistant is shown (T-13), and the sentence says so;
  - file contents are sent only after a plan is approved (T-12), and approval is made by a person in the web app; the quote
    step before it does send a description of each file, and QUOTE_CONSENT says exactly what;
  - a sentence about the cloud route says what leaves, where it is processed, how long it stays and how to delete it,
    and only what the repository documents say (no region is named for the search models, because none is pinned; the OCR sentence names
    the reader production runs, Mistral AI, because it receives the sanitized page images);
  - local-only says what the Bridge does, not what the AI app the person uses may do (it may send what it reads);
  - private contribution and catalog publication are two separate acts with two separate texts (D8).

  Every sentence is bound to the fact it relies on in lib/connect/consent-facts.ts; a test fails for a sentence without
  a binding, and for a binding whose cited line no longer says it.

  The only slot is a device label, always in quotes, never trusted. No figure is typed here: every number on a
  consent screen is filled from the quote or the grant by the screen itself.
*/

/** Recorded on every ConsentRecord. Bump when any sentence below changes. */
export const CONNECT_CONSENT_TEXT_VERSION = "connect-consent-v6";

/** The device name is supplied by the computer being connected and is shown as unverified. */
export const CONNECT_DEVICE_LABEL_UNVERIFIED = "(name not verified)";

export const BRIDGE_LOGIN_CONSENT = {
  device: (label: string) => `“${label}” is asking to connect to your TAVONEL account.`,
  canDo:
    "Once connected, the TAVONEL Bridge on that computer can look at the folders you add to it, sort the files it finds, and prepare a plan for you to review.",
  cannotDo:
    "It cannot add a folder by itself, send any file before you approve a plan, or change anything in your Worlds.",
  agentSees: "The AI assistant you use with the Bridge sees only counts and totals unless you allow more.",
  limits:
    "You set how many files, how much data and how much processing this computer may use, and until when. TAVONEL enforces those limits, not the Bridge.",
  disconnect: "You can disconnect this computer at any time from your workspace, and it stops working at once.",
} as const;

/*
  What the quote step sends. Read from app/api/v1/uploads/quote/route.ts and lib/intake-approval.ts (readManifestEntry): each
  file is described by a name, type, size, a SHA-256 of its contents and a page claim; the endpoint refuses a body that
  carries more than metadata. The name field (originalFilename) only has to be a valid name with a qualified extension
  (shared/qualifiedDocumentInputs.ts), so the Bridge sends a neutral one (PlanItemName.quoteName), never the real name.
*/
export const QUOTE_CONSENT = {
  sends:
    "To price a plan, the Bridge first sends TAVONEL a description of each file: a neutral name that keeps only the file extension, its type, size, a fingerprint of its contents, and a page count or estimate.",
  names: "Real file names are sent only after you approve the plan, and only if you chose to share names.",
  noContent: "A quote sends no file content. File contents are sent only after you approve the plan.",
  advisory: "A quote reserves nothing and charges nothing.",
} as const;

export const ROUTE_CONSENT = {
  cloud_native: {
    heading: "Send these files to TAVONEL",
    what: "These files are sent to TAVONEL as file contents and compiled there, and you review the result before it becomes your active World.",
    when: "File contents are sent only after you approve the plan.",
  },
  cloud_ocr: {
    heading: "Send these scanned files to TAVONEL",
    what: "These scans and image-only files are sent to TAVONEL as file contents, read by text recognition that TAVONEL runs on Mistral AI's OCR service, and then compiled.",
    when: "File contents are sent only after you approve the plan, and the plan shows the pages and credits this uses first.",
  },
  /* Shown with either cloud route: where the bytes go, how long they stay, how to remove them. */
  cloud: {
    stored:
      "File contents are stored with Cloudflare and checked on Google Cloud servers in Seoul before anything reads them.",
    search: "TAVONEL's search models, which run on Cloudflare Workers AI, read passages of your compiled documents and the questions you ask.",
    region: "TAVONEL does not fix the region where those search models run, so that processing may happen outside Korea.",
    kept: "TAVONEL keeps your files until you delete the source or your workspace, or until a legal duty requires otherwise.",
    protected: "Stored files are write-once and protected from removal for a set period after they are created, so a deletion is not instant.",
    delete:
      "To delete a source, a workspace owner or administrator requests its deletion in the workspace; removal then follows the schedule in the processing addendum.",
    training: "TAVONEL does not use your document contents to train shared models.",
    providers: "The full list of providers, what each receives and where, is published at tavonel.com/subprocessors.",
  },
  local_native: {
    heading: "Keep these files on this computer",
    what: "These files stay on this computer. The World is built here, and the Bridge sends none of their content to TAVONEL.",
    later: "You can choose the TAVONEL cloud route for any of them later; the World you built here stays as it is.",
  },
  local_only: {
    heading: "Build without uploading",
    what: "The Bridge does not upload any file from this computer. Only the files this computer can read and build itself are processed.",
    aiApp: "Your AI app may still send what it reads, such as the counts or file names you allowed it to see, to its own provider.",
    skipped: "Some files are listed as skipped because reading them needs the TAVONEL cloud route. The plan names each one and says why.",
    offer: "For any of those files you can choose the cloud route. That moves only the files you pick, and it asks for your agreement first.",
  },
  moveToCloud: {
    heading: "Use the TAVONEL cloud route for these files",
    what: "Only the files you picked are sent to TAVONEL, after you approve the plan. Your other files stay as they are.",
  },
  approve: {
    sends: "Approving sends the selected files on the routes you agreed to, and uses the pages and credits the plan shows.",
    stays: "Files on the local route stay on this computer and use no credits.",
    limits: "TAVONEL will not go beyond the limits you set for this computer.",
    stop: "You can pause or cancel the rest at any time. Files already processed stay processed.",
    person: "Only you can approve a plan, in your signed-in workspace. The assistant cannot.",
  },
} as const;

export const SHARE_WITH_AGENT_CONSENT = {
  aggregates:
    "Your AI assistant sees counts and totals only: how many files of each kind, how much data, and what it would use. It does not see file names or text.",
  names:
    "Your AI assistant also sees the names of the files you selected. Your AI provider receives those names as part of the conversation.",
  redacted_content:
    "Your AI assistant can also read a short excerpt of one file at a time. Text that looks like passwords or keys, and identity numbers, is masked on this computer first, on a best-effort basis, so some can be missed. Your AI provider receives each excerpt as part of the conversation.",
  change: "You can change this here at any time. The change applies to what the assistant sees next.",
} as const;

export const CONTRIBUTION_CONSENT = {
  private: {
    heading: "Add this World to your own workspace",
    what: "This copies the World into your TAVONEL workspace, where it is private to you.",
    reuse: "TAVONEL does not list it, share it, reuse it for anyone else, or use it to train or test any model.",
    label: "It is marked as imported and not checked by TAVONEL until it is compiled again here.",
    delete: "You can ask for it to be deleted at any time.",
  },
  catalog: {
    heading: "Publish this World in the TAVONEL catalog",
    grant:
      "You give TAVONEL a non-exclusive, worldwide licence to display this World and distribute it to buyers.",
    covers: "The licence covers the World package. It does not include your original files unless you add them.",
    withdraw:
      "You can withdraw the World. Withdrawing stops future sales; people who already have it keep what they have.",
    rights: "You confirm that you have the right to license everything in it and that it holds no one else's private information.",
    review: "TAVONEL reviews every listing and can remove one if its rights are in doubt.",
    noTraining: "TAVONEL does not train or test models on it unless you tick the separate box below.",
    trainingBox: "Also allow TAVONEL to use this World to train or test models.",
  },
} as const;

/** The separate box above is unticked unless the person ticks it. */
export const CONTRIBUTION_TRAINING_BOX_DEFAULT = false;

/** Every fixed sentence with its dotted path (the key a fact binding uses). The device label slot is filled with a neutral name. */
export function connectConsentEntries(): readonly (readonly [string, string])[] {
  const out: (readonly [string, string])[] = [];
  const walk = (path: string, value: unknown): void => {
    if (typeof value === "string") out.push([path, value]);
    else if (typeof value === "function") out.push([path, (value as (label: string) => string)("Desk Laptop")]);
    else if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) walk(`${path}.${key}`, child);
  };
  walk("BRIDGE_LOGIN_CONSENT", BRIDGE_LOGIN_CONSENT);
  walk("QUOTE_CONSENT", QUOTE_CONSENT);
  walk("ROUTE_CONSENT", ROUTE_CONSENT);
  walk("SHARE_WITH_AGENT_CONSENT", SHARE_WITH_AGENT_CONSENT);
  walk("CONTRIBUTION_CONSENT", CONTRIBUTION_CONSENT);
  return out;
}

export function allConnectConsentSentences(): readonly string[] {
  return connectConsentEntries().map(([, sentence]) => sentence);
}

/*
  Where a person can read more, per sentence. The sentences carry no figure (no retention period, no day count): the
  periods are in the processing addendum, and the consent screen links it next to each cloud sentence. Hrefs are paths on
  tavonel.com; the addendum path is the one the repository's own policy manifest (public/policy/processing-terms-*.json)
  uses.
*/
export type ConsentLearnMoreHref = "/subprocessors" | "/privacy" | "/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md";
export type ConsentLearnMore = { readonly label: string; readonly href: ConsentLearnMoreHref };

const SUBPROCESSORS: ConsentLearnMore = { label: "Subprocessors", href: "/subprocessors" };
const PRIVACY: ConsentLearnMore = { label: "Privacy notice", href: "/privacy" };
const ADDENDUM: ConsentLearnMore = { label: "Processing addendum", href: "/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md" };

export const CONSENT_LEARN_MORE: Readonly<Record<string, readonly ConsentLearnMore[]>> = {
  "ROUTE_CONSENT.cloud.stored": [SUBPROCESSORS],
  "ROUTE_CONSENT.cloud.search": [SUBPROCESSORS],
  "ROUTE_CONSENT.cloud.region": [SUBPROCESSORS, ADDENDUM],
  "ROUTE_CONSENT.cloud.kept": [PRIVACY, ADDENDUM],
  "ROUTE_CONSENT.cloud.protected": [ADDENDUM, PRIVACY],
  "ROUTE_CONSENT.cloud.delete": [PRIVACY, ADDENDUM],
  "ROUTE_CONSENT.cloud.training": [ADDENDUM],
  "ROUTE_CONSENT.cloud.providers": [SUBPROCESSORS],
};
