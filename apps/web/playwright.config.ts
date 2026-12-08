import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PLAYWRIGHT_PORT ?? 3120);
const baseURL = `http://app.localhost:${port}`;

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: {
    timeout: 10_000
  },
  fullyParallel: true,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL,
    trace: "on-first-retry"
  },
  webServer: {
    command: `pnpm exec next dev --hostname app.localhost --port ${port}`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      SERAI_FORCE_DEMO: "1",
      SERAI_AUTH_MODE: "local",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_ACCESS_MODE: "open",
      NEXT_PUBLIC_APP_URL: baseURL
    }
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] }
    }
  ]
});
