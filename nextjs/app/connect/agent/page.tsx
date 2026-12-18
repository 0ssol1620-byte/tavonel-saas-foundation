import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import V34Page from "@/components/v34/shell/v34-page";
import { ConnectAgentBody } from "@/components/connect-agent/agent-page";
import { AGENT_COPY } from "@/components/connect-agent/copy";
import { ConnectSurface } from "@/components/connect/connect-surface";
import { bridgeReleaseFromChannel } from "@/lib/connect/bridge-release";
import { connectAgentPageEnabled, connectDevicePageEnabled, connectUiFixtureEnabled } from "@/lib/connect/agent-page-flag";
import { parseConnectLocale } from "@/lib/connect/consent-locale";
import { parseFixtureScenario } from "@/lib/connect/ui-fixture";
import { MCP_TOOLS, MCP_TOOL_COUNT_WORD } from "@/lib/mcp-tools";
import { remoteMcpEnabled } from "@/lib/remote-mcp";
import { routeViewport } from "@/lib/v34/route-metadata";
import channel from "@/public/developer/channel.json";

/*
  WO-CN-12A/B. /connect/agent behind TAVONEL_CONNECT_AGENT_PAGE_ENABLED (exactly "true"; default off). Off: a 404 with its own
  title, the same discipline as the retired /customers page, and no link to it exists anywhere (nothing in the nav, the
  sitemap or llms.txt). The page reads the flag on each request, so switching it needs no rebuild.

  It stays out of the sitemap and answers noindex while it is behind a flag: a sitemap entry is a request to index, and the page
  must not ask for that and 404 in the same crawl. Switching it on is one commit that adds the sitemap and llms.txt entries and
  drops the noindex together (lib/seo-surface.test.ts holds the two in step).
*/

export const viewport = routeViewport("/connect/agent");

type Search = Promise<Record<string, string | string[] | undefined>>;

const NOT_FOUND: Metadata = {
  title: "Not found — TAVONEL",
  description: "There is nothing at this address. The link may be out of date, or the page may never have existed — here is the way back into the site.",
  alternates: { canonical: null },
  robots: { index: false, follow: true },
  openGraph: { title: "Not found — TAVONEL", description: "There is nothing at this address.", type: "website", siteName: "TAVONEL" },
};

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  await connection();
  if (!connectAgentPageEnabled()) return NOT_FOUND;
  const copy = AGENT_COPY[parseConnectLocale((await searchParams).lang)];
  return { title: copy.meta.title, description: copy.meta.description, alternates: { canonical: null }, robots: { index: false, follow: false } };
}

export default async function Page({ searchParams }: { searchParams: Search }) {
  await connection();
  if (!connectAgentPageEnabled()) notFound();
  const query = await searchParams;
  const locale = parseConnectLocale(query.lang);
  const fixture = connectUiFixtureEnabled();
  return (
    <V34Page path={"/connect/agent"} surface="deep">
      <ConnectAgentBody
        locale={locale}
        remoteOpen={remoteMcpEnabled()}
        release={bridgeReleaseFromChannel(channel)}
        deviceLoginOpen={connectDevicePageEnabled()}
        toolCount={{ word: MCP_TOOL_COUNT_WORD, count: MCP_TOOLS.length }}
        statusPanel={fixture ? <ConnectSurface mode="fixture" scenario={parseFixtureScenario(query.scenario)} locale={locale} view="computer" /> : undefined}
      />
    </V34Page>
  );
}
