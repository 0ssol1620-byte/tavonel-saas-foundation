import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import V34Page from "@/components/v34/shell/v34-page";
import { ConnectSurface } from "@/components/connect/connect-surface";
import { UI_COPY } from "@/components/connect/copy";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { connectDevicePageEnabled, connectUiFixtureEnabled } from "@/lib/connect/agent-page-flag";
import { parseConnectLocale } from "@/lib/connect/consent-locale";
import { parseFixtureScenario } from "@/lib/connect/ui-fixture";
import { routeViewport } from "@/lib/v34/route-metadata";

/*
  WO-CN-08. Where a person approves a computer, behind TAVONEL_CONNECT_DEVICE_PAGE_ENABLED (exactly "true"; default off).
  Off: a 404 and no link anywhere. On, with no server routes behind it yet, the page says the feature is not open for the account
  and shows no consent sentence: a sentence about sign-in must not appear before the sign-in it describes exists. The
  sample-data adapter is chosen only by TAVONEL_CONNECT_UI_FIXTURE, which is refused on a production deployment.

  A device code is a short-lived secret of the person's own: it is read from the address only to prefill the field, only when it has
  the shape of a code, and is never written to a log, a title or an analytics event by this page.
*/

export const viewport = routeViewport("/connect/device");

type Search = Promise<Record<string, string | string[] | undefined>>;

const NOT_FOUND: Metadata = {
  title: "Not found — TAVONEL",
  description: "There is nothing at this address. The link may be out of date, or the page may never have existed — here is the way back into the site.",
  alternates: { canonical: null },
  robots: { index: false, follow: true },
  openGraph: { title: "Not found — TAVONEL", description: "There is nothing at this address.", type: "website", siteName: "TAVONEL" },
};

const CODE = /^[A-Za-z0-9-]{4,24}$/;

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  await connection();
  if (!connectDevicePageEnabled()) return NOT_FOUND;
  const locale = parseConnectLocale((await searchParams).lang);
  const title = `${UI_COPY[locale].device.title} — TAVONEL`;
  return { title, description: UI_COPY[locale].device.lead, alternates: { canonical: null }, robots: { index: false, follow: false } };
}

export default async function Page({ searchParams }: { searchParams: Search }) {
  await connection();
  if (!connectDevicePageEnabled()) notFound();
  const query = await searchParams;
  const locale = parseConnectLocale(query.lang);
  const rawCode = Array.isArray(query.code) ? query.code[0] : query.code;
  const initialCode = rawCode && CODE.test(rawCode) ? rawCode : "";
  const fixture = connectUiFixtureEnabled();
  return (
    <V34Page path={"/connect/device"} surface="deep">
      <div lang={locale}>
        <Hero variant="sub" surface="deep" title={UI_COPY[locale].device.title} lead={fixture ? UI_COPY[locale].device.lead : undefined} />
        <Section surface="deep">
          <ConnectSurface mode={fixture ? "fixture" : "unavailable"} scenario={parseFixtureScenario(query.scenario)} locale={locale} view="device" initialCode={initialCode} />
        </Section>
      </div>
    </V34Page>
  );
}
