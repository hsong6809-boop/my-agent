import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "src/renderer/src") },
  },
  test: {
    include: ["tests/unit/**/*.test.js", "tests/unit/**/*.test.ts"],
    environment: "node",
    globals: true,
    testTimeout: 15_000,
    hookTimeout: 15_000,
    pool: "forks",
    maxWorkers: 4,
  },
});
