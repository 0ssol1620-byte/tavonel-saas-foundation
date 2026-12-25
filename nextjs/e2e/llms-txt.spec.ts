const playwrightPackage = process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } = "test" in playwrightModule ? playwrightModule : playwrightModule.default;

// The served half of lib/llms-txt.test.ts. No page is opened, so one project is enough.
for (const path of ["/llms.txt", "/llms-full.txt"]) {
  test(`${path} is served and carries no stale string`, async ({ request }, testInfo) => {
    test.skip(testInfo.project.name !== "1440", "no viewport to vary");
    const response = await request.get(path);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/plain");
    const body = await response.text();
    expect(body).not.toMatch(/\b3 files\b/);
    expect(body).not.toContain("0.1.2");
  });
}
