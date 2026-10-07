import { test as base, expect, type Page } from "@playwright/test";

export const DEMO_ADMIN = { email: "admin@payflow.test", password: "payflow-demo" };

// Every test starts from the seeded data set, and every failure ships with the
// context Argus needs to triage it: the ARIA snapshot of the page at the moment of
// failure, console errors, and any 4xx/5xx responses.
export const test = base.extend<{ resetDb: void; failureContext: void }>({
  resetDb: [
    async ({ request }, use) => {
      // About 1 in 50 fresh-server runs, this first request never reaches the server
      // (found by Argus's flake detector; keep-alive ruled out, see docs/Argus_Writeup_Harsh_Londhekar.pdf).
      // Reset is idempotent, so retry with a short timeout instead of failing the test.
      for (let attempt = 1; ; attempt++) {
        try {
          await request.post("/api/test/reset", { timeout: 2_000 });
          break;
        } catch (err) {
          if (attempt === 3) throw err;
          console.warn(`[fixtures] reset attempt ${attempt} failed; retrying`);
        }
      }
      await use();
    },
    { auto: true },
  ],
  failureContext: [
    async ({ page }, use, testInfo) => {
      const consoleErrors: string[] = [];
      const failedRequests: string[] = [];
      page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
      page.on("response", (r) => {
        if (r.status() >= 400) failedRequests.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
      });
      await use();
      if (testInfo.status !== testInfo.expectedStatus) {
        let aria = "";
        try {
          aria = await page.locator("body").ariaSnapshot({ timeout: 2_000 });
        } catch {
          aria = "(page unavailable)";
        }
        await testInfo.attach("argus-context", {
          body: JSON.stringify({ url: page.url(), aria, consoleErrors, failedRequests }, null, 2),
          contentType: "application/json",
        });
      }
    },
    { auto: true },
  ],
});

export { expect };

export async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email").fill(DEMO_ADMIN.email);
  await page.getByLabel("Password").fill(DEMO_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByTestId("current-user")).toHaveText("Payroll Admin");
}

export async function openTab(page: Page, name: string) {
  await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name }).click();
  await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
}
