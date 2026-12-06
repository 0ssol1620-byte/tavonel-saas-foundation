/*
  WO-CN-08 — the seam between the Connect screens and the server routes CN-05 (source grant, device login) and CN-06 (ingest plan
  store) build. The screens call this interface and nothing else, so they were written, tested and reviewed before those routes
  exist, and the day an HTTP adapter exists it replaces `createFixturePort` without editing a screen.

  Types only: no import of a value, so a client bundle that imports this file pulls in nothing. The shapes are the ones the
  work orders already fixed: SourceGrant, IngestPlan (contracts.ts), PlanQuote and Approval (plan-quote.ts, built and reviewed in
  CN-04). Nothing here is a second definition of a price, a limit or a consent.

  What an HTTP adapter must keep true, because the screens rely on it (each is a CN-05/CN-06 acceptance line):
   - every call is authorised by the signed-in session; no bridge credential can call any of these;
   - the server, not the screen, enforces limits, plan state, quote freshness and single use of a quote;
   - a failure is one ConnectErrorCode, never a thrown string.
*/

import type { PlanQuote, PlanConsents, Approval } from "./plan-quote";
import type { ConnectErrorCode } from "./error-codes";
import type { IngestPlan, ItemRouteState, RoutePolicy, ShareWithAgent, SkipReason, SourceGrant } from "./contracts";

export type PortResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: ConnectErrorCode };

/** The five limits a person sets for one computer (design 4.3). Whole numbers; `validUntil` is ISO 8601 with an offset. */
export type EnvelopeValues = {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxCredits: number;
  readonly maxCreditsPerPlan: number;
  readonly validUntil: string;
};

export type ThisComputer = {
  readonly grant: SourceGrant;
  /** What the bridge last said about itself; both null when it has not been heard from. */
  readonly bridge: { readonly version: string | null; readonly lastSeenAt: string | null };
  /** Folder aliases the person added on that computer. Never a path. */
  readonly roots: readonly { readonly rootId: string; readonly alias: string }[];
  /** Used so far under this grant, as TAVONEL counts it. */
  readonly used: { readonly files: number; readonly bytes: number; readonly credits: number };
};

export type PlanDetailItem = {
  readonly itemId: string;
  /** Always present: the neutral name (`file-001.pdf`). */
  readonly quoteName: string;
  /** The real name; shown only when the grant lets the assistant see names, and null otherwise. */
  readonly displayName: string | null;
  readonly bytes: number;
  readonly route: ItemRouteState;
  readonly skipReason: SkipReason | null;
};

export type PlanDetail = {
  readonly plan: IngestPlan;
  /** Null until a quote exists (a draft plan has none). */
  readonly quote: PlanQuote | null;
  /** A window of the items, not all of them; `itemsTotal` is the real count. */
  readonly items: readonly PlanDetailItem[];
  readonly itemsTotal: number;
};

export type PlanApprovalRequest = {
  readonly planId: string;
  /** The digest of the quote the person was shown; the server refuses any other. */
  readonly quoteDigest: string;
  readonly approve: Approval;
  readonly consents: PlanConsents;
};

/** What a computer asking to connect looks like to the person approving it. The label is the computer's own word, never verified. */
export type DeviceRequest = {
  readonly userCode: string;
  readonly deviceLabel: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  /** The server's suggestion for the five limits; the person edits it. The screen invents no default. */
  readonly suggested: EnvelopeValues;
};

export type DeviceDecision =
  | { readonly decision: "deny" }
  | {
      readonly decision: "approve";
      readonly envelope: EnvelopeValues;
      readonly shareWithAgent: ShareWithAgent;
      readonly routePolicy: RoutePolicy;
      /** The version of the sentences the person was shown (consentTextVersionFor). */
      readonly textVersion: string;
      /** The person's separate yes to the sentence beside a sharing level wider than counts; true only then (buildDeviceApproveDecision). */
      readonly shareConsent: boolean;
    };

export type GrantSettings = { readonly shareWithAgent?: ShareWithAgent; readonly routePolicy?: RoutePolicy };

export interface ConnectUiPort {
  /** `fixture` is sample data and every screen says so; `live` is the signed-in person's own account. */
  readonly mode: "fixture" | "live";
  /** The computers connected to this account. Empty means none yet. */
  thisComputers(): Promise<PortResult<readonly ThisComputer[]>>;
  updateEnvelope(grantId: string, values: EnvelopeValues): Promise<PortResult<ThisComputer>>;
  updateGrantSettings(grantId: string, settings: GrantSettings): Promise<PortResult<ThisComputer>>;
  /** Stops the computer at once (the sentence BRIDGE_LOGIN_CONSENT.disconnect says so). */
  disconnect(grantId: string): Promise<PortResult<ThisComputer>>;
  listPlans(grantId: string): Promise<PortResult<readonly IngestPlan[]>>;
  getPlan(planId: string): Promise<PortResult<PlanDetail>>;
  /**
   * A fresh quote, made with the agreements the person has ticked so far (the quote leaves out files on a route that has no
   * agreement yet). Reserves and charges nothing. `null` asks again with what the server already recorded.
   */
  requote(planId: string, consents: PlanConsents | null): Promise<PortResult<PlanDetail>>;
  approvePlan(request: PlanApprovalRequest): Promise<PortResult<PlanDetail>>;
  lookupDevice(userCode: string): Promise<PortResult<DeviceRequest>>;
  decideDevice(userCode: string, decision: DeviceDecision): Promise<PortResult<{ readonly grantId: string | null }>>;
}
