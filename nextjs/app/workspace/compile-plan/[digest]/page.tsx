import type { Metadata } from "next";
import { notFound } from "next/navigation";
import CompilePlanApproval from "@/components/compile-plan-approval";
import s from "./page.module.css";

/*
  W36-11 — the screen a person approves a compile plan on.

  The route is static in shape and reads its one parameter: the plan digest a preflight returned to their AI.
  Everything about the plan, the approval and the receipt is read and written by /api/v1/compile-plans/** in
  the person's own session, so this page holds no plan and needs no server-side credential. A digest that is
  not a digest is a 404 here rather than a screen that asks the API about a string that cannot name a plan.

  It sits under /workspace so the workspace shell's chrome and `noindex` apply; nothing links to it yet except
  the `where` a preflight answers with, which is what makes it reachable at all.
*/

export const metadata: Metadata = {
  title: "Approve a compile plan — TAVONEL",
  robots: { index: false, follow: false },
};

const DIGEST = /^sha256:[a-f0-9]{64}$/;

export default async function CompilePlanApprovalPage({ params }: { params: Promise<{ digest: string }> }) {
  const { digest } = await params;
  if (!DIGEST.test(digest)) notFound();
  return (
    <main className={s.page}>
      <CompilePlanApproval digest={digest} />
    </main>
  );
}
