import { isLiveCommerce, readCommercialState } from "@/lib/commercial-state";
import { TRIAL_WORLD_SENTENCE } from "@/lib/compile-limits";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";
import { v34Route } from "@/lib/v34/routes";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import V34Page from "@/components/v34/shell/v34-page";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import s from "./billing.module.css";

/*
  /billing is the hub a reader lands on when they ask "where do I pay, see usage or get a refund".
  It owns no billing data itself: every card is a link to the page that does, and the status line
  on each says what is true on this deployment right now. The state is read from
  `lib/commercial-state.ts` (the one answer every surface shares), so this page cannot promise a
  checkout the pricing page says is closed. The trial numbers come from `TRIAL_ALLOWANCE`, which
  `lib/trial-allowance.test.ts` pins to the database policy row.
*/

export type BillingAction = { href: string; label: string; title: string; body: string; status: string };

export function billingActions(live: boolean, charges: boolean): BillingAction[] {
  return [
    {
      href: "/workspace/settings?view=plan",
      label: "Open plan and usage",
      title: "Your plan and usage",
      body: "See which plan your workspace is on, the evaluation allowance it has left, and the pages a compile has used.",
      status: "Needs sign-in. Your workspace shows the plan it is on.",
    },
    {
      href: "/pricing",
      label: "See plans and prices",
      title: "Plans and prices",
      body: "What each plan includes, what it costs per month, and what a compile can use before it starts.",
      status: charges
        ? "Card checkout is open."
        : live
          ? "Card checkout is not open yet. You can start the free evaluation now and choose a plan later."
          : "Card checkout is not open yet. Plans are arranged with us for now.",
    },
    {
      href: "/refunds",
      label: "Read the refund terms",
      title: "Cancellation and refunds",
      body: "When a charge can be refunded, how to cancel, and what happens to your data afterwards.",
      status: charges ? "These terms apply to live charges." : "No live charges are taken yet, so these are the terms that will apply.",
    },
    {
      href: "/contact",
      label: "Ask about billing",
      title: "A billing question",
      body: "An invoice, volume past the included pages, or something these pages do not answer. A person reads it.",
      status: "Open to everyone, no account needed.",
    },
  ];
}

export default function Billing() {
  const record = v34Route("billing");
  const live = isLiveCommerce();
  const charges = readCommercialState().liveChargesEnabled;
  const actions = billingActions(live, charges);
  return (
    <V34Page route="billing">
      <RouteJsonLd route="billing" />
      <Hero variant="sub" surface="deep" eyebrow={record.ogLabel} title={record.heading} lead={record.description} />
      <Section surface="deep" title="Where to go" lead="Each card opens the page that holds the real figures. This page shows none of its own.">
        <ul className={s.grid}>
          {actions.map((a) => (
            <li key={a.href} className={s.card}>
              <h3 className={s.cardTitle}>{a.title}</h3>
              <p className={s.cardBody}>{a.body}</p>
              <p className={s.status}>{a.status}</p>
              <ButtonLink href={a.href} tone="onDark">{a.label}</ButtonLink>
            </li>
          ))}
        </ul>
      </Section>
      <Section surface="deep" title="How credits work">
        <p>Credits pay for the pages a compile reads, and the balance is checked before a compile starts.</p>
        <p>
          {live
            ? `The free evaluation lasts ${TRIAL_ALLOWANCE.days} days and covers up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages. ${TRIAL_WORLD_SENTENCE} No card is needed, and nothing is charged until you choose a plan. It opens once your workspace accepts the processing terms.`
            : "An evaluation of your own sources is arranged with us while self-service intake is closed. The public World is free to explore."}
          {" "}The free evaluation includes one read-only API key and one remote MCP connection. Paid plans include API keys and MCP.
        </p>
      </Section>
    </V34Page>
  );
}
