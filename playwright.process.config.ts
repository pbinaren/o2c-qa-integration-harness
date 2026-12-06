import { defineConfig } from "@playwright/test";

// Dedicated configuration for process-level tests. These tests start their own
// application processes on dynamically allocated ports, so no default
// baseURL or webServer is configured here. The existing API test
// configuration (playwright.config.ts) is intentionally left unchanged.
export default defineConfig({
  testDir: "./tests/process",
  fullyParallel: false,
  workers: 1,
  timeout: 90000,
  expect: {
    timeout: 5000,
  },
  reporter: "list",
});
