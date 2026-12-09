





import "@/app/tavonel-workspace.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import LoginClient, { type LoginAvailability } from "./login-client";
import { BILLING_OFFERS, planAvailability, readConfiguredBillingOffers, type BillingOfferCode } from "@/lib/billing-catalog";
import { servedAvailability } from "@/lib/checkout-intent";
import { emailSignInOffered } from "@/lib/email-sign-in";

/*
  Sign in (the body is `./login-client.tsx`).

  Catalog v2 (WO-CAT-2, lead decision L1). Whether a plan carried in the address is bought or requested is
  decided here, on the server, by the same `planAvailability` /pricing reads, from what the product delivers
  and which price ids this deployment holds. The client receives the answer as data and reads no environment
  of its own, so /login and /pricing cannot disagree about a plan: the moment one is purchasable, the Buy
  link on /pricing and "One step before checkout." here say so together. Rendered per request, because the
  answer follows this deployment's environment, not the build's.
*/
export const dynamic = "force-dynamic";

export default function LoginPage() {
  const configured = readConfiguredBillingOffers();
  const availability = Object.fromEntries(
    (Object.keys(BILLING_OFFERS) as BillingOfferCode[]).map((code) => [code, servedAvailability(planAvailability(code, configured))]),
  ) as LoginAvailability;
  /*
    The second door, read here because it is an operator setting and this page is rendered per
    request. Off unless somebody has opened it after proving a link reaches a reader who is not on
    the project's team (`docs/runbooks/EMAIL_SIGN_IN.md`), which is a fact this process cannot see.
  */
  return <LoginClient availability={availability} emailSignIn={emailSignInOffered()} />;
}
