import { afterAll, beforeAll, expect, test } from "vitest";
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { estimateTokens } from "@loreai/core";
import {
  tokenTablePlugin,
  writeTokenTable,
} from "../script/token-table-plugin";

const core = resolve(__dirname, "../../core");
let dir: string;
let bundled: { estimateTokens: typeof estimateTokens };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lore-token-table-"));
  const outfile = join(dir, "tokenize.cjs");
  await build({
    entryPoints: [join(core, "src/tokenize.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    plugins: [tokenTablePlugin()],
  });
  writeTokenTable(core, dir);
  bundled = createRequire(import.meta.url)(outfile) as typeof bundled;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.each([
  "The widget cache expires after 90 seconds.",
  "constructor __proto__ toString hasOwnProperty valueOf",
  "const x = { a: 1 };\n\n\tif (x?.a !== undefined) return `${x.a}`;",
  "Grüße, 한국어 텍스트, 日本語, العربية, 👩‍👩‍👧‍👦 \u{1F9FF}\uFFFD",
  "<|endoftext|> aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 3.14159265358979",
])("the smaller table counts like the full one: %s", (text) => {
  expect(bundled.estimateTokens(text)).toBe(estimateTokens(text));
});

test("counts with the table, not with the fallback", () => {
  // 41 characters: 9 tokens, or 14 by the fallback.
  const text = "The widget cache expires after 90 seconds";
  expect(bundled.estimateTokens(text)).toBeLessThan(10);
});

test("falls back to an estimate for a table that is left out", () => {
  expect(
    bundled.estimateTokens("nine chars", { providerID: "anthropic" }),
  ).toBe(4);
});
