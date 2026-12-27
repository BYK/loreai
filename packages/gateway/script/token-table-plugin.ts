/**
 * Token tables for `lore mcp`, which runs once for each open agent session.
 *
 * `tokenize.ts` imports three tables of ai-tokenizer, 13 MB of code that takes
 * over 200 MB of memory, used or not. Recall counts with only one of them. As
 * JSON in a file of its own, read at the first count, it takes about 30 MB.
 */
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Plugin } from "esbuild";

const ENCODING = "cl100k_base";
export const TOKEN_TABLE_FILE = `${ENCODING}.json`;

interface Encoding {
  name: string;
  pat_str: string;
  special_tokens: Record<string, number>;
  stringEncoder: Record<string, number>;
  binaryEncoder: [Uint8Array, number][];
}

// The words come from the table's own keys, so they must not find what every
// object inherits, such as "constructor". Counting never decodes.
const LOAD_TABLE = `
  let table;
  const load = () => {
    if (table) return table;
    table = require("./${TOKEN_TABLE_FILE}");
    Object.setPrototypeOf(table.stringEncoder, null);
    for (const entry of table.binaryEncoder) entry[0] = Uint8Array.from(entry[0]);
    return table;
  };
  for (const key of ["name", "pat_str", "special_tokens", "stringEncoder", "binaryEncoder"])
    Object.defineProperty(exports, key, { enumerable: true, get: () => load()[key] });
`;

const NO_TABLE = `
  Object.defineProperty(exports, "binaryEncoder", {
    enumerable: true,
    get: () => { throw new Error("This bundle has no such token table"); },
  });
`;

/** Makes the bundle read its table from {@link TOKEN_TABLE_FILE} beside it. */
export function tokenTablePlugin(): Plugin {
  return {
    name: "token-table",
    setup(build) {
      build.onResolve({ filter: /^ai-tokenizer\/encoding\// }, ({ path }) => ({
        path,
        namespace: "token-table",
      }));
      build.onLoad({ filter: /.*/, namespace: "token-table" }, ({ path }) => ({
        contents: path.endsWith(`/${ENCODING}`) ? LOAD_TABLE : NO_TABLE,
      }));
      build.onResolve(
        { filter: /.*/, namespace: "token-table" },
        ({ path }) => ({ path, external: true }),
      );
    },
  };
}

export function writeTokenTable(coreDir: string, outDir: string): void {
  const encoding = createRequire(`${coreDir}/`)(
    `ai-tokenizer/encoding/${ENCODING}`,
  ) as Encoding;
  const { name, pat_str, special_tokens, stringEncoder } = encoding;
  const binaryEncoder = encoding.binaryEncoder.map(([bytes, rank]) => [
    [...bytes],
    rank,
  ]);
  writeFileSync(
    join(outDir, TOKEN_TABLE_FILE),
    JSON.stringify({
      name,
      pat_str,
      special_tokens,
      stringEncoder,
      binaryEncoder,
    }),
  );
}
