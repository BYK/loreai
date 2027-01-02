// Mutation testing for the encryption code, in packages/core/src/crypto.
//
// Separate from stryker.config.mjs because this one blocks: CI runs it on every
// pull request that touches the encryption code or its tests, and fails below
// `thresholds.break`. See quality/MUTATION_TESTING.md.
//
//   pnpm mutation:crypto
import base from "./stryker.config.mjs";

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...base,
  vitest: { configFile: "vitest.mutation.crypto.config.ts" },
  concurrency: 4, // as many as a CI machine has cores; about 6 minutes
  mutate: ["packages/core/src/crypto/*.ts"],
  htmlReporter: { fileName: "reports/mutation-crypto/index.html" },
  // Measured: 94.26% on 2027-01-02. Raise it when the score rises, never lower it.
  thresholds: { high: 95, low: 92, break: 92 },
  jsonReporter: { fileName: "reports/mutation-crypto/mutation.json" },
};
