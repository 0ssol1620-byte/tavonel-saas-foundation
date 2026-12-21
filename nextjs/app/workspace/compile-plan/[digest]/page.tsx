import type { Metadata } from "next";
import { notFound } from "next/navigation";
import CompilePlanApproval from "@/components/compile-plan-approval";
import v34 from "@/components/v34/tokens.module.css";
import s from "./page.module.css";

/*
  W36-11 — the screen a person approves a compile plan on.

  The route carries the plan's digest as its 64 hex characters, not as `sha256:<hex>`: a colon in a path segment
  is legal but awkward everywhere it is handled (copied, encoded, matched), and the plan's own name for the
  digest is restored here, in one place, before anything reads or posts it. A segment that is not 64 hex
  characters is a 404 rather than a screen that asks the API about a string that cannot name a plan.

  Everything else about the plan -- the read, the approval, the receipt -- is /api/v1/compile-plans/** in the
  person's own session, so this page holds no plan and needs no server-side credential. It sits under
  /workspace so the workspace shell's chrome and `noindex` apply; nothing links to it yet, which is why the
  screen is reachable only from a preflight's `where`.
*/

export const metadata: Metadata = {
  title: "Approve a compile plan — TAVONEL",
  robots: { index: false, follow: false },
};

const HEX = /^[a-f0-9]{64}$/;

export default async function CompilePlanApprovalPage({ params }: { params: Promise<{ digest: string }> }) {
  const { digest } = await params;
  // A link copied in either spelling opens the same plan; the API is asked about `sha256:<hex>` only.
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  if (!HEX.test(hex)) notFound();
  // D-02 / D-04: this route renders outside WorkspaceUltimateShell, so it carries the V34 token
  // scope itself. Without it the page inherited the dark :root ground and TruthLabel's --v34-*
  // names resolved to nothing.
  return (
    <main id="main" tabIndex={-1} className={`${v34.site} ${v34.paper} ${s.page}`}>
      <div className={s.inner}>
        <CompilePlanApproval digest={`sha256:${hex}`} />
      </div>
    </main>
  );
}
