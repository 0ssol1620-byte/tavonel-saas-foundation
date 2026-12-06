/*
  WO-CN-12A / WO-CN-08 — the switches for the Connect pages. Each is on only when the variable is exactly the string "true"
  (the same rule as TAVONEL_AGENT_PROPOSALS_ENABLED); unset, empty, "TRUE", "1" and "yes" are off. Off means the page answers 404
  and no link to it is rendered anywhere.

  The fixture switch is a third, separate one: it lets a page show labelled sample data from lib/connect/ui-fixture.ts so a
  browser test and a reviewer can see every state before the server routes exist. It can never be on in production.
*/

type Env = Readonly<Record<string, string | undefined>>;

export const CONNECT_AGENT_PAGE_FLAG = "TAVONEL_CONNECT_AGENT_PAGE_ENABLED";
export const CONNECT_DEVICE_PAGE_FLAG = "TAVONEL_CONNECT_DEVICE_PAGE_ENABLED";
export const CONNECT_UI_FIXTURE_FLAG = "TAVONEL_CONNECT_UI_FIXTURE";

/** `/connect/agent`: read-access cards and the bridge install card. */
export const connectAgentPageEnabled = (env: Env = process.env): boolean => env[CONNECT_AGENT_PAGE_FLAG] === "true";

/** `/connect/device`: where a person approves a computer. Separate stage (S3), so a separate switch. */
export const connectDevicePageEnabled = (env: Env = process.env): boolean => env[CONNECT_DEVICE_PAGE_FLAG] === "true";

/** Sample data for the connect screens. Refused on a production deployment even when the variable is set. */
export const connectUiFixtureEnabled = (env: Env = process.env): boolean =>
  env[CONNECT_UI_FIXTURE_FLAG] === "true" && env.VERCEL_ENV !== "production";
