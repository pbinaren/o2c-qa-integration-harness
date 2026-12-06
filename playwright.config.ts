import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testIgnore: ["tests/unit/**", "tests/repository/**", "tests/process/**"],
  fullyParallel: true,
  reporter: "html",
  timeout: 30000,
  expect: {
    timeout: 5000,
  },
  use: {
    baseURL: process.env.BASE_URL ?? "http://127.0.0.1:3000",
  },
});
