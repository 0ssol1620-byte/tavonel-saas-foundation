/*
  WO-CN-00 — the Connect consent sentences (design 4.4, 5.1, 9.2, 10; threat T-12, T-13). No import at all, so the
  client panels and the Bridge's own text can use it without pulling in a Node built-in.

  Tier A copy. Fixed wording: lib/connect/consent.test.ts holds every sentence as an exact string, so changing
  one is a visible edit in a reviewed file. The tests also refuse a digit, a plan name, a token or a key-like
  string here, and refuse the words that would frame the cloud route as the lesser path.

  What the sentences must keep true:
  - the cloud route is a route, never a downgrade, and local-only is described by what it does;
  - the person's AI provider receives whatever the assistant is shown (T-13), and the sentence says so;
  - nothing is sent before a plan is approved (T-12), and approval is made by a person in the web app;
  - private contribution and catalog publication are two separate acts with two separate texts (D8).

  The only slot is a device label, always in quotes, never trusted. No figure is typed here: every number on a
  consent screen is filled from the quote or the grant by the screen itself.
*/

/** Recorded on every ConsentRecord. Bump when any sentence below changes. */
export const CONNECT_CONSENT_TEXT_VERSION = "connect-consent-v1";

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

export const ROUTE_CONSENT = {
  cloud_native: {
    heading: "Send these files to TAVONEL",
    what: "These files are sent to TAVONEL and compiled there, and the result is checked before it can become your active World.",
    when: "Nothing is sent until you approve the plan.",
  },
  cloud_ocr: {
    heading: "Send these scanned files to TAVONEL",
    what: "These scans and image-only files are sent to TAVONEL, read with TAVONEL's text recognition, and then compiled.",
    when: "Nothing is sent until you approve the plan, and the plan shows the pages and credits this uses first.",
  },
  local_native: {
    heading: "Keep these files on this computer",
    what: "These files stay on this computer. The World is built here, and TAVONEL receives no content from them.",
    later: "You can choose the TAVONEL cloud route for any of them later; the World you built here stays as it is.",
  },
  local_only: {
    heading: "Nothing leaves this computer",
    what: "Only the files this computer can read and build itself are processed, and no file content is sent anywhere.",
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
    "Your AI assistant can also read a short excerpt of one file at a time, with secrets and identity numbers masked on this computer first. Your AI provider receives each excerpt as part of the conversation.",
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

/** Every fixed sentence, flattened, for the tests that look at all of them. The device label slot is filled with a neutral name. */
export function allConnectConsentSentences(): readonly string[] {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    else if (typeof value === "function") out.push((value as (label: string) => string)("Desk Laptop"));
    else if (value && typeof value === "object") for (const child of Object.values(value)) walk(child);
  };
  for (const group of [BRIDGE_LOGIN_CONSENT, ROUTE_CONSENT, SHARE_WITH_AGENT_CONSENT, CONTRIBUTION_CONSENT]) walk(group);
  return out;
}
