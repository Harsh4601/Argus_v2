import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PORT ?? 4310);

export default defineConfig({
  testDir: "./tests",
  // The app uses one in-memory store that every test resets, so tests run serially.
  fullyParallel: false,
  workers: 1,
  timeout: 15_000,
  expect: { timeout: 3_000 },
  retries: 0, // Argus does its own flake analysis; blind retries would hide signal.
  reporter: [["list"], ["json", { outputFile: process.env.ARGUS_REPORT_FILE ?? "test-results/results.json" }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    actionTimeout: 5_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npx tsx app/server/index.ts",
    url: `http://localhost:${PORT}/api/health`,
    // The assistant runs on the scripted test double in E2E: no API key, $0, deterministic.
    // Tests chat from one IP many times over; the per-client rate limit is for public deploys.
    env: { PORT: String(PORT), ASSISTANT_PROVIDER: process.env.ASSISTANT_PROVIDER ?? "scripted", ASSISTANT_RATE_LIMIT: "100000" },
    reuseExistingServer: !process.env.CI && !process.env.ARGUS_FRESH_SERVER,
    timeout: 30_000,
  },
});
