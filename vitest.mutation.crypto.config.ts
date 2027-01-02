import path from "node:path";
import { defineConfig } from "vitest/config";

// The tests that exercise packages/core/src/crypto, for stryker.crypto.config.mjs.
// A test file left out here can't kill any mutant.
export default defineConfig({
  resolve: {
    alias: {
      "@loreai/core": path.resolve(__dirname, "packages/core/src"),
    },
  },
  test: {
    include: [
      "packages/core/test/crypto.test.ts",
      "packages/core/test/crypto-examples.test.ts",
      "packages/core/test/stored-formats.test.ts", // comes with #2202
      "packages/core/test/keystore.test.ts",
      "packages/core/test/keystore-sync.test.ts",
      "packages/core/test/team-keys.test.ts",
    ],
    setupFiles: ["./packages/core/test/setup.ts"],
    globalSetup: ["./packages/core/test/global-setup.ts"],
    environment: "node",
    pool: "forks",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: { NODE_ENV: "test", SENTRY_ENABLED: "0", LORE_DEBUG: "0" },
  },
});
