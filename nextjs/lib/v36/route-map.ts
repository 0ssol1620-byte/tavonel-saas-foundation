/*
  W36-22: the V36 companion design mapped onto the routes this app already has.

  V36 adds no site. Its sixteen workspace screens and the 49 routes inherited from V35.1 are
  each pointed at an existing path, and every path named here is checked against the app
  directory by route-map.test.ts, so the map cannot name a page that does not exist.

  `evidence` is deliberately never above CODE: the V36 rule is that missing evidence is unknown,
  not pass, and nothing in this repository can show a deployed or customer-verified state.
*/

/** The five states EXECUTION.md keeps separate; a route's state is the strongest one with a receipt. */
export const V36_TRUTH_STATES = ["DESIGN", "CODE", "TESTED", "DEPLOYED", "CUSTOMER_VERIFIED"] as const;
export type V36TruthState = (typeof V36_TRUTH_STATES)[number];

export type V36Coverage = "present" | "partial" | "gap";

export interface V36Screen {
  /** The screen key in the V36 prototype's `screen` table. */
  readonly id: string;
  readonly title: string;
  /** Existing paths that carry this screen today; the first is the primary one. */
  readonly routes: readonly string[];
  readonly coverage: V36Coverage;
  readonly evidence: V36TruthState;
  /** What is missing against the V36 definition; empty only when coverage is "present". */
  readonly gap: string;
}

export const V36_SCREENS: readonly V36Screen[] = [
  { id: "connect", title: "Connect your AI", routes: ["/connect", "/workspace/ask"], coverage: "partial", evidence: "CODE",
    gap: "No host capability matrix (verified / limited / unsupported / untested per transport, auth, polling, citation)." },
  { id: "discovery", title: "Grants and census", routes: ["/workspace/sources", "/workspace/connections"], coverage: "partial", evidence: "CODE",
    gap: "Upload census adds up (lib/file-states.ts) and now says why sources are held; a connector grant's scope is not shown beside it and connector items are not in that census." },
  { id: "organize", title: "Organize without moving originals", routes: ["/workspace/sources"], coverage: "gap", evidence: "DESIGN",
    gap: "No virtual-collection, duplicate or edition-candidate proposal view." },
  { id: "ontology", title: "Ontology questions", routes: ["/workspace/world"], coverage: "partial", evidence: "CODE",
    gap: "Ontology viewer and rename preview exist. The question card asks and answers through /api/v1/ontology/questions while TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED is \"true\"; answers are not yet shown beside the objects they change." },
  { id: "preflight", title: "Processing plan", routes: ["/workspace", "/pricing"], coverage: "partial", evidence: "CODE",
    gap: "Intake approval and quote exist. A stored plan (digest, eligible routes, cost interval, budget cap, expiry) is read and approved on /workspace/compile-plan/[digest] while the plan routes are on; the app's own intake flow does not cut that plan yet." },
  { id: "compile", title: "Compile and validate", routes: ["/workspace/runs"], coverage: "present", evidence: "CODE",
    gap: "" },
  { id: "world", title: "Your compiled World", routes: ["/workspace/world", "/world"], coverage: "present", evidence: "CODE",
    gap: "" },
  { id: "evidence", title: "Answer with exact evidence", routes: ["/workspace/ask", "/evidence"], coverage: "present", evidence: "CODE",
    gap: "" },
  { id: "changes", title: "Keep knowledge current", routes: ["/workspace/changes", "/changes"], coverage: "present", evidence: "CODE",
    gap: "" },
  { id: "access", title: "Access and governance", routes: ["/workspace/connections", "/workspace/settings"], coverage: "partial", evidence: "CODE",
    gap: "Revoke exists; the before-retrieval / generation / export enforcement points are not shown to the user." },
  { id: "router", title: "Routing policy", routes: ["/benchmarks"], coverage: "gap", evidence: "DESIGN",
    gap: "Router control plane is server-side only; no customer-facing route policy screen." },
  { id: "transfer", title: "Transfer a revision", routes: ["/product/compiled-world"], coverage: "partial", evidence: "CODE",
    gap: "Signed export exists; no import preview with signature, compatibility and rights checks." },
  { id: "exchange", title: "World Exchange", routes: ["/catalog", "/marketplace"], coverage: "partial", evidence: "DESIGN",
    gap: "Both routes are held in the V34 registry; no listing may be shown until rights and payment gates pass." },
  { id: "trust", title: "Trust in the lifecycle", routes: ["/security", "/trust"], coverage: "present", evidence: "CODE",
    gap: "" },
  { id: "developers", title: "Build on knowledge", routes: ["/developers", "/workspace/developer"], coverage: "present", evidence: "CODE",
    gap: "" },
  { id: "strategy", title: "Market and roadmap", routes: [], coverage: "gap", evidence: "DESIGN",
    gap: "Internal planning content; intentionally not a product screen." },
];

export type V36LegacyGroup = "marketing" | "product" | "trust" | "insights" | "exchange";

export interface V36LegacyRoute {
  /** The V35.1 route name from EXECUTION.md. */
  readonly name: string;
  readonly group: V36LegacyGroup;
  /** The existing path it is served from. */
  readonly path: string;
  /** "same" when the V35.1 name is a live path here; "folded" when another route now carries it. */
  readonly how: "same" | "folded";
}

const same = (group: V36LegacyGroup, name: string, path = `/${name}`): V36LegacyRoute => ({ name, group, path, how: "same" });
const folded = (group: V36LegacyGroup, name: string, path: string): V36LegacyRoute => ({ name, group, path, how: "folded" });

export const V36_LEGACY_ROUTES: readonly V36LegacyRoute[] = [
  same("marketing", "home", "/"), same("marketing", "platform"), same("marketing", "solutions"), same("marketing", "personal"),
  same("marketing", "research"), same("marketing", "creators"), same("marketing", "teams"), same("marketing", "enterprise"),
  same("marketing", "developers"), same("marketing", "company"), same("marketing", "contact"), same("marketing", "pricing"),
  same("marketing", "outcomes"), same("marketing", "film"), same("marketing", "community"),
  same("product", "world"), same("product", "evidence"), same("product", "changes"), same("product", "autopilot"),
  same("product", "connect"), same("product", "studio"), same("product", "compiler"), same("product", "steward"),
  same("product", "skills"),
  folded("product", "agent-workflow", "/connect/agent"),
  folded("product", "local-runtime", "/connect/device"),
  folded("product", "ontology-studio", "/workspace/world"),
  folded("product", "world-transfer", "/product/compiled-world"),
  folded("product", "router-lab", "/benchmarks"),
  same("trust", "security"), same("trust", "governance"), same("trust", "methods"), same("trust", "federation"),
  same("trust", "capabilities"), same("trust", "engineering"), same("trust", "billing"),
  folded("insights", "insights", "/journal"),
  folded("insights", "insight-compiler", "/journal/compiler"),
  folded("insights", "insight-mcp", "/journal/mcp"),
  folded("insights", "insight-revision", "/journal/revision"),
  folded("insights", "insight-markets", "/journal/markets"),
  folded("insights", "insight-property", "/journal/property"),
  folded("insights", "insight-research", "/journal/research"),
  same("insights", "markets"), same("insights", "trading"), same("insights", "realestate"),
  same("exchange", "catalog"), same("exchange", "marketplace"),
  folded("exchange", "exchange-desk", "/marketplace"),
];
