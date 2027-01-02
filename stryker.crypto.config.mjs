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
  mutate: ["packages/core/src/crypto/*.ts"],
  htmlReporter: { fileName: "reports/mutation-crypto/index.html" },
  jsonReporter: { fileName: "reports/mutation-crypto/mutation.json" },
};
