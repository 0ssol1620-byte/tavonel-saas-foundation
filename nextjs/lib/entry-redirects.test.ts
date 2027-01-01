import { describe, expect, it } from "vitest";
import nextConfig from "../next.config.mjs";

describe("guessed entry addresses", () => {
  it("sends /mcp to /connect and /signup to /login, temporarily", async () => {
    const redirects = await nextConfig.redirects!();
    expect(redirects).toContainEqual({ source: "/mcp", destination: "/connect", permanent: false });
    expect(redirects).toContainEqual({ source: "/signup", destination: "/login", permanent: false });
  });
});
