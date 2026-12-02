import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright e2e (plan Phase 6.3, AC 21 + AC 33).
 *
 * Runs against an already started stack (no webServer here, so the destructive flows can never
 * hit the real `giapha` DB by accident):
 *   backend  : NestJS on DATABASE_URL=giapha_e2e (`npm run db:seed-e2e` first), e.g. PORT=4100
 *   AI       : rag on :5001 with AI_DATA_SOURCE_URL pointing at that backend
 *   frontend : `next dev --port 3002` with BACKEND_INTERNAL_URL / BACK_END_AI_URL pointing at both
 * Accounts are the synthetic users in backend/test/fixtures/db/e2e-users.json.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1, // one shared database + per-phone login rate limits
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3002",
    locale: "vi-VN",
    trace: "retain-on-failure",
    navigationTimeout: 90_000,
  },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
  ],
});
