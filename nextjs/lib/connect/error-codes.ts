/*
  WO-CN-00 — every machine code the Connect surfaces (bridge, agent additions, ingest routes) can return,
  each with a sentence a customer can read and one thing to do next. No imports: later work orders import this.

  Not added to lib/api-error-codes.ts yet. That catalogue is scanned by a test and is a serialization point;
  the integration work order merges the two after the owner lanes land. A few codes share a name with one there (NOT_FOUND,
  IDEMPOTENCY_CONFLICT, INTAKE_PRICE_STALE, TRIAL_*): the meaning is the same, the text here is written for the
  person using a Bridge or an agent rather than for a developer reading the API reference.

  Messages carry no id, token, path or file name, and say what happened and what the person can do. `next` is
  never empty. A route that is not available is described by what is available instead; a cloud route is never
  described as the lesser path.
*/

export const CONNECT_ERRORS = {
  // Flags, rate, store
  FLAG_OFF: { message: "This part of TAVONEL is not turned on for your account yet.", next: "Nothing is wrong on your side. Use the web workspace for now; this page will offer it when it is ready for you." },
  UNAVAILABLE: { message: "TAVONEL could not answer this just now.", next: "Wait a moment and ask again. Nothing was changed." },
  RATE_LIMITED: { message: "You are asking faster than TAVONEL allows right now.", next: "Wait a short while and try again." },
  INPUT_INVALID: { message: "The request had something TAVONEL does not accept.", next: "Ask again using only the options the tool lists." },
  NOT_FOUND: { message: "TAVONEL could not find that.", next: "Check that it belongs to this account, or list your items again." },
  NETWORK_UNAVAILABLE: { message: "This computer could not reach TAVONEL.", next: "Check the internet connection and try again. Anything already saved on this computer is kept." },

  // Login, grant, platform
  NOT_LOGGED_IN: { message: "This computer is not connected to your TAVONEL account.", next: "Run the login command from the Connect page and approve it in your browser." },
  GRANT_EXPIRED: { message: "This computer's connection to TAVONEL has run past its end date.", next: "Open your workspace, extend or renew the connection, then continue." },
  GRANT_REVOKED: { message: "This computer was disconnected from your TAVONEL account.", next: "Nothing more will be sent. To connect again, run the login command from the Connect page." },
  UNSUPPORTED_PLATFORM: { message: "The Bridge does not run on this kind of computer or folder yet.", next: "Run the doctor command to see what is supported, or use the web uploader for these files." },
  CHANNEL_DIGEST_MISMATCH: { message: "The Bridge files on this computer do not match the published version.", next: "Download the Bridge again from the Connect page and do not use the current copy." },
  API_KEY_AUDIENCE_INVALID: { message: "This credential is not meant for this part of TAVONEL.", next: "Use the credential created for this purpose, or connect again from the Connect page." },
  DEVICE_LOGIN_PENDING: { message: "Waiting for you to approve this computer in your browser.", next: "Open the approval page, check the computer's name and choose Allow." },
  DEVICE_LOGIN_DENIED: { message: "The connection request was declined.", next: "If that was a mistake, start the login again from this computer." },
  DEVICE_CODE_EXPIRED: { message: "The approval code ran out of time before it was used.", next: "Start the login again to get a new code." },
  DEVICE_CODE_USED: { message: "This approval code was already used.", next: "Start the login again to get a new code." },
  TRIAL_LOCAL_ONLY: { message: "Your current account can scan and build on this computer but cannot send files to TAVONEL.", next: "Upgrade from the billing page to send files, or keep working on this computer." },
  GRANT_LIMIT_REACHED: { message: "This account already has as many connected computers as TAVONEL allows.", next: "Disconnect a computer you no longer use from your workspace, then connect this one again." },

  // Roots, scan, selection
  ROOT_NOT_APPROVED: { message: "That folder has not been added to the Bridge by you.", next: "Add it yourself with the add-root command, then ask again." },
  ROOT_UNSUPPORTED: { message: "That folder cannot be read safely by the Bridge.", next: "Choose a regular folder on this computer's own drive, such as a documents folder." },
  SCAN_BUDGET_EXCEEDED: { message: "The folder is larger than one scan covers, so the scan stopped early and says so.", next: "Add a smaller folder, or narrow the exclusions, and scan again." },
  SCAN_FAIL_CLOSED: { message: "The scan stopped because something looked unsafe, and nothing was recorded.", next: "Run the doctor command, fix what it reports, then scan again." },
  PLAN_NOT_FOUND: { message: "That plan is not on this computer any more.", next: "Scan the folder again to make a new plan." },
  PLAN_STALE: { message: "The folder changed since this plan was made.", next: "Scan again so the plan matches what is on disk now." },
  PLAN_LIMIT_REACHED: { message: "You already have as many plans waiting for your decision as TAVONEL allows.", next: "Approve a waiting plan in your workspace, or disconnect the computer that sent it; a plan nobody approves ends on its own after a day. Then send this one again." },
  ITEM_NOT_FOUND: { message: "That file is not part of this plan.", next: "List the plan's files again and pick one from the list." },
  ITEM_CHANGED: { message: "That file changed after it was scanned, so it was not sent.", next: "Scan again and review the file; other files in the plan are not affected." },
  READ_NOT_ALLOWED: { message: "This computer's connection is not set up to read file contents.", next: "Turn on content reading for this computer in your workspace, or continue with file types and sizes only." },
  DEFAULT_DENY_CLASS: { message: "Files that look like secrets, keys or locked documents are held back and cannot be forced in.", next: "Remove the secret from the file, or leave it out of the plan." },
  NOTHING_TO_UNDO: { message: "There is no recent change to undo.", next: "Review the plan as it is, or change the selection again." },

  // Routes, quote, consent
  ROUTE_NOT_AVAILABLE: { message: "The cloud route for this kind of file is not available yet.", next: "Build these files on this computer, or choose another file type for the cloud route." },
  ROUTE_POLICY_LOCAL_ONLY: { message: "This computer is set to keep every file on this computer.", next: "To use the cloud route for chosen files, allow it for those files in your workspace; nothing else changes." },
  ROUTE_NOT_LOCAL: { message: "Those files are not set to be built on this computer.", next: "Choose the local route for them, then build again." },
  ROUTE_CONSENT_MISSING: { message: "These files have not been agreed to for the route they are on, so they were not sent.", next: "Open the plan in your workspace and agree to that route for these files." },
  CONSENT_ROUTE_MISSING: { message: "The plan has a route that still needs your agreement.", next: "Open the plan in your workspace and agree to each route it uses, then submit it again." },
  QUOTE_STALE: { message: "The prices in this plan are out of date.", next: "Ask for a new quote and review it before approving." },
  INTAKE_PRICE_STALE: { message: "The price changed since you last looked.", next: "Review the new quote and approve it again." },
  SOURCE_EXCEEDS_PROCESSING_CEILING: { message: "A file is larger than TAVONEL can process in one piece.", next: "Split the file or leave it out of the plan." },
  PROPOSAL_PREVIEW_CHANGED: { message: "The plan changed after you were shown it.", next: "Open the plan again, review what changed, and then approve." },
  PROPOSAL_BASE_NOT_HEAD: { message: "The World moved on after this suggestion was made.", next: "Ask for a new suggestion based on the current World." },
  PROPOSAL_OPEN_LIMIT: { message: "You already have as many suggestions waiting as TAVONEL allows.", next: "Confirm or withdraw some of the waiting suggestions in Changes, then try again." },
  IDEMPOTENCY_CONFLICT: { message: "That request was already made with different details.", next: "Start the request again as a new one." },

  // Approval, transfer, allowance
  ENVELOPE_EXCEEDED: { message: "This would go beyond the limits you set for this computer.", next: "Raise the limits in your workspace, or send a smaller part of the plan." },
  NOT_APPROVED: { message: "You have not approved this plan yet, so nothing was sent.", next: "Open the plan in your workspace and approve it." },
  PLAN_APPROVAL_EXPIRED: { message: "Your approval for this plan ran out of time before the files were sent.", next: "Open the plan and approve it again." },
  NEEDS_ALLOWANCE: { message: "The pages included in your account for this period are used up, so sending paused. Files already sent keep processing.", next: "Upgrade from the billing page, then say continue; you will see a new quote first." },
  UPLOAD_REFUSED: { message: "TAVONEL declined a file, so sending stopped for that file.", next: "Open the plan to see which file and why; the other files are not affected." },
  WATCH_NOT_ALLOWED: { message: "Keeping a folder in sync has not been allowed for this computer.", next: "Allow it for this computer in your workspace, then start it again." },
  TRIAL_FILE_TOO_LARGE: { message: "That file is larger than your current account can send.", next: "Use a smaller file, or upgrade from the billing page." },
  TRIAL_ARCHIVE_NOT_INCLUDED: { message: "Your current account cannot send archive files.", next: "Send the files inside the archive one at a time, or upgrade from the billing page." },

  // Local build, packages, worlds
  ENGINE_NOT_INSTALLED: { message: "Building on this computer is not installed yet.", next: "Install the local builder from the Connect page, or use the cloud route for these files." },
  BUILD_FAILED: { message: "The build on this computer did not finish, and nothing was saved.", next: "Run the doctor command and try again; your files were not changed." },
  PACKAGE_INVALID: { message: "That World package did not pass its check.", next: "Rebuild the World, or download it again, and check it again." },
  WORLD_NOT_FOUND: { message: "That World is not available.", next: "List your Worlds and pick one from the list." },
  WORLD_NOT_ACTIVE: { message: "That World is not active yet.", next: "Open it in your workspace and activate it first; activating is your decision." },

  // Contribution, catalog, purchase
  CONTRIBUTE_NOT_AVAILABLE: { message: "Giving a World to TAVONEL is not open for this option yet.", next: "Keep the World on this computer, or use the option that is available." },
  RIGHTS_INCOMPLETE: { message: "The rights for everything in this World have not been filled in.", next: "Complete the rights checklist for every source, then try again." },
  LICENCE_MISSING: { message: "The licence agreement for this World has not been accepted.", next: "Read and accept the licence on the contribution page, then try again." },
  LISTING_NOT_FREE: { message: "This listing is not free, so it cannot be added with one click.", next: "Open the listing to see how to get it." },
  LISTING_NOT_PURCHASABLE: { message: "This listing cannot be bought right now.", next: "Open the listing for its current status." },
  SALE_NOT_OPEN: { message: "Buying Worlds is not open yet.", next: "Check back later; free Worlds can still be added where offered." },
} as const satisfies Record<string, { readonly message: string; readonly next: string }>;

export type ConnectErrorCode = keyof typeof CONNECT_ERRORS;

export const CONNECT_ERROR_CODES = Object.keys(CONNECT_ERRORS) as readonly ConnectErrorCode[];

/** The error result every Connect tool returns. `message` and `next` are plain language; the code is for programs. */
export type ConnectToolError = {
  readonly ok: false;
  readonly code: ConnectErrorCode;
  readonly message: string;
  readonly next: string;
};

export function connectToolError(code: ConnectErrorCode): ConnectToolError {
  const entry = CONNECT_ERRORS[code];
  return { ok: false, code, message: entry.message, next: entry.next };
}

export function isConnectErrorCode(value: unknown): value is ConnectErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CONNECT_ERRORS, value);
}
