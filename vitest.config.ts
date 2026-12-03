import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/repository/**/*.test.ts"],
    exclude: ["node_modules", "tests/api", "dist"],
  },
});
