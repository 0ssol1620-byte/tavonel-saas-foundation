import { WALKTHROUGH_STEPS } from "./walkthrough";

/*
  The one quotation on the home page: the official announcement's own sentence, word for word,
  under the figures (taste synthesis 2026-12-12, Top 3: one quotation on a hairline with its
  source under it).

  It lives outside lib/v34/walkthrough.ts on purpose. That module is in the client graph --
  components/v34/walkthrough/walkthrough.tsx is a client component and imports WALKTHROUGH_STEPS
  from it -- so a quotation defined there would ship to the browser for markup the server has
  already rendered, and the page's first load would grow for words it never runs (PR #363).

  The site carries no customer quotation: no name, logo or quote on this deployment belongs to a
  customer. So the one quotation is the source speaking about the revision the walkthrough
  follows, which is also what the product is for -- words that stay attached to where they came
  from. walkthrough.test.ts holds the URL to the official host and the wording to the release, so
  an edit here that drifts from the source fails.
*/
export const WALKTHROUGH_QUOTE = {
  text: "NIST has issued Special Publication (SP) 800-53 Release 5.2.0, Security and Privacy Controls for Information Systems and Organizations, which focuses on improving the security and reliability of software updates and patches in response to Executive Order 14306 on strengthening the Nation’s cybersecurity.",
  source: "NIST CSRC: NIST Releases Revision to SP 800-53 Controls",
  date: "27 August 2025",
  url: WALKTHROUGH_STEPS[0]!.record.url,
} as const;
