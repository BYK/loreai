/**
 * Bundle @loreai/gateway into a self-contained CJS package for npm/npx.
 *
 * Produces:
 *   dist/index.cjs — single CJS bundle (gateway + core + all JS deps)
 *   dist/bin.cjs   — thin CLI wrapper with Node.js version check
 *
 * Everything is bundled except:
 *   - node:* built-ins (resolved at runtime)
 *
 * Source code is pure Node.js — no `Bun.*` polyfill layer is needed.
 * (xxHash64 lives in src/xxhash.ts as a standalone module since there is
 * no Node.js equivalent of `Bun.hash.xxHash64`.)
 *
 * Debug IDs are injected into the JS + sourcemap after bundling for Sentry
 * source map resolution. When SENTRY_AUTH_TOKEN is set, sourcemaps are
 * uploaded to Sentry and then deleted (they shouldn't ship to users).
 */
import * as esbuild from "esbuild";
import { buildVersion } from "./build-version";
import {
  copyFileSync,
  existsSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { PLACEHOLDER_DEBUG_ID, injectDebugId } from "./debug-id";
import { findOrtWebDir } from "./ort-web-plugin";
import { ortNpmDualPlugin } from "./ort-npm-plugin";
import { jsoncParserEsmPlugin } from "./jsonc-parser-plugin";
import {
  TOKEN_TABLE_FILE,
  tokenTablePlugin,
  writeTokenTable,
} from "./token-table-plugin";
import { describeUiAssets, stageUiAssets } from "./ui-assets";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = dirname(here);
const repoRoot = dirname(dirname(packageDir));
const distDir = join(packageDir, "dist");

// Read version from package.json for build-time injection
const pkg = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
) as { version: string };
const cliVersion = buildVersion(pkg.version);

const jsPath = join(distDir, "index.cjs");
const mapPath = join(distDir, "index.cjs.map");

// ---------------------------------------------------------------------------
// Clean + create dist
// ---------------------------------------------------------------------------

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// ---------------------------------------------------------------------------
// Lore UI: build the SPA (packages/ui) and stage it into dist/ui (files +
// ui-manifest.json + precompressed siblings) so every bundle below serves the
// same content-hashed assets at /ui from the directory next to it.
// ---------------------------------------------------------------------------

console.log(`  ${describeUiAssets(await stageUiAssets({ build: "always" }))}`);

// ---------------------------------------------------------------------------
// esbuild: single CJS bundle with polyfills injected
// ---------------------------------------------------------------------------

// External: Node built-ins + native/unused deps from @huggingface/transformers.
// onnxruntime-node: .node native binaries that esbuild can't handle.
// sharp: image processing for vision models, not needed for text embeddings.
// sqlite-vec: resolves a native loadable extension (vec0.{so,dylib,dll}) at
//   runtime via its platform optionalDependency — must stay external on the npm
//   path. (The SEA binary embeds the extension per-target as an asset and sets
//   __LORE_VEC_EXTENSION_PATH__ at runtime — see build-binary-sea.ts / #956.)
const external = ["node:*", "onnxruntime-node", "sharp", "sqlite-vec"];

// Remap @sentry/bun → @sentry/node so the CJS bundle gets Node-native
// Sentry integrations (http server instrumentation via diagnostics_channel)
// instead of @sentry/bun's BunServer integration which uses Bun-only APIs
// (server.reload, headers.toJSON) that the Node.js polyfill doesn't provide.
// Resolve @sentry/node via @sentry/bun (its direct dependency), since
// @sentry/node is not a direct dependency of this package.
const sentryBunEntry = createRequire(`${packageDir}/`).resolve("@sentry/bun");
const sentryNodeEntry = createRequire(`${sentryBunEntry}/`).resolve(
  "@sentry/node",
);
const sentryNodePlugin: esbuild.Plugin = {
  name: "sentry-bun-to-node",
  setup(build) {
    build.onResolve({ filter: /^@sentry\/bun$/ }, () => ({
      path: sentryNodeEntry,
    }));
  },
};

// ESM/CJS interop shim: see script/import-meta-url.js for rationale.
// Injected into every CJS esbuild call so the static `import.meta.url`
// token in source can be safely rewritten via `define` without triggering
// the `empty-import-meta` warning. ESM builds don't need this — esbuild
// emits a real `import.meta` for them.
const importMetaUrlShim = join(packageDir, "script", "import-meta-url.js");

await esbuild.build({
  entryPoints: [join(packageDir, "src/index.ts")],
  bundle: true,
  format: "cjs",
  target: "node22",
  platform: "node",
  // Resolve #db/driver → driver.node.ts (node:sqlite)
  conditions: ["node"],
  external,
  outfile: jsPath,
  sourcemap: true,
  minify: true,
  logLevel: "info",
  legalComments: "none",
  plugins: [sentryNodePlugin, jsoncParserEsmPlugin(packageDir)],
  // Inject ESM/CJS interop shim so `import.meta.url` can be rewritten
  // via `define` (the static `import.meta` token would otherwise be
  // dropped to empty in CJS output, triggering esbuild's
  // `empty-import-meta` warning).
  inject: [importMetaUrlShim],
  // Build-time constants
  define: {
    "import.meta.url": "import_meta_url",
    LORE_CLI_VERSION: JSON.stringify(cliVersion),
    __SENTRY_DEBUG_ID__: JSON.stringify(PLACEHOLDER_DEBUG_ID),
  },
});

// ---------------------------------------------------------------------------
// MCP server — dist/mcp.cjs
// ---------------------------------------------------------------------------
// Agents start `lore mcp` with every session and do not wait for it. It answers
// their first questions from this small file, and then loads the engine. Only
// the parts of @loreai/core that it names are included.

const coreSource = join(repoRoot, "packages", "core", "src");

await esbuild.build({
  entryPoints: [join(packageDir, "src/cli/mcp.ts")],
  bundle: true,
  format: "cjs",
  target: "node22",
  platform: "node",
  conditions: ["node"],
  external,
  outfile: join(distDir, "mcp.cjs"),
  minify: true,
  logLevel: "info",
  legalComments: "none",
  plugins: [
    {
      name: "only-what-is-used",
      setup(build) {
        build.onResolve({ filter: /^@loreai\/core$/ }, () => ({
          path: join(coreSource, "index.ts"),
          sideEffects: false,
        }));
        build.onResolve({ filter: /^\.{1,2}\// }, ({ importer, ...args }) => {
          if (!importer.startsWith(coreSource)) return undefined;
          const path = resolve(args.resolveDir, args.path);
          const file = [`${path}.ts`, join(path, "index.ts")].find(existsSync);
          return file ? { path: file, sideEffects: false } : undefined;
        });
      },
    },
  ],
  define: { LORE_CLI_VERSION: JSON.stringify(cliVersion) },
});

// The engine could be a part of index.cjs, but that takes over 300 MB in every
// one of these processes.
await esbuild.build({
  entryPoints: [join(packageDir, "src/cli/mcp-engine.ts")],
  bundle: true,
  format: "cjs",
  target: "node22",
  platform: "node",
  conditions: ["node"],
  external,
  outfile: join(distDir, "mcp-engine.cjs"),
  minify: true,
  logLevel: "info",
  legalComments: "none",
  plugins: [jsoncParserEsmPlugin(packageDir), tokenTablePlugin()],
  inject: [importMetaUrlShim],
  define: {
    "import.meta.url": "import_meta_url",
    LORE_CLI_VERSION: JSON.stringify(cliVersion),
  },
});

writeTokenTable(join(repoRoot, "packages", "core"), distDir);

// ---------------------------------------------------------------------------
// Bun ESM bundle — for @loreai/opencode plugin running under Bun
// ---------------------------------------------------------------------------
// Uses conditions: ["bun"] so #db/driver resolves to driver.bun.ts (bun:sqlite).
// Same @sentry/bun → @sentry/node remap as the CJS build — Sentry's Node SDK
// uses the Node APIs Bun provides and avoids Bun-only integration assumptions.
// No Node.js polyfills needed — this runs natively under Bun.

await esbuild.build({
  entryPoints: [join(packageDir, "src/index.ts")],
  bundle: true,
  format: "esm",
  target: "esnext",
  platform: "node",
  conditions: ["bun"],
  // @loreai/core is INLINED into the Bun ESM bundle (like the CJS bundle).
  //
  // History: core used to be kept external here so the OpenCode plugin's copy
  // of core and the in-process gateway's copy shared ONE module instance —
  // specifically the original-fetch handle in fetch-interceptor.ts. With two
  // separate copies, installFetchInterceptor()'s double-install guard saw its
  // own copy's empty handle and each copy installed its own interceptor,
  // stacking them into an infinite request loop (gateway → interceptor →
  // gateway → …). Externalizing core is also what forced it to be a runtime
  // dependency (#1024), dragging core's ~480 MB ML tree into raw-npm installs.
  //
  // That invariant now lives in a process-global: fetch-interceptor.ts stores
  // the original fetch under Symbol.for("lore.fetchInterceptor.originalFetch"),
  // so every copy of core in the process shares one handle regardless of how
  // many times core is bundled/instantiated (#1027). Inlining is therefore
  // safe — and removes the external-core dep + its transitive weight.
  //
  // `undici` stays external (and is lazily imported only on the Node path in
  // fetch.ts) so it is never bundled or evaluated under Bun — real undici@7
  // hangs on streaming response reads under Bun, so the Bun path uses native
  // fetch instead and never touches undici. It is safe as a devDependency ONLY
  // because the Bun path never imports it (the undici import is Node-only and
  // lazy); if the Bun path ever imports undici, it must become a runtime dep.
  external: [
    "bun:*",
    "node:*",
    "undici",
    "onnxruntime-node",
    "sharp",
    "sqlite-vec",
  ],
  outfile: join(distDir, "index.bun.js"),
  sourcemap: false,
  minify: true,
  logLevel: "info",
  legalComments: "none",
  plugins: [sentryNodePlugin, jsoncParserEsmPlugin(packageDir)],
  define: {
    LORE_CLI_VERSION: JSON.stringify(cliVersion),
    __SENTRY_DEBUG_ID__: JSON.stringify(PLACEHOLDER_DEBUG_ID),
  },
});

// ---------------------------------------------------------------------------
// Embedding worker — separate CJS file next to index.cjs
// ---------------------------------------------------------------------------
// LocalProvider in core/embedding.ts spawns this via node:worker_threads.
// The binary build has its own vendored path (__LORE_VENDOR_WORKER_URL__),
// but the npm CJS bundle needs an actual file alongside index.cjs.

await esbuild.build({
  entryPoints: [join(packageDir, "..", "core", "src", "embedding-worker.ts")],
  bundle: true,
  format: "cjs",
  target: "node22",
  platform: "node",
  conditions: ["node"],
  // Dual backend: bundle the real onnxruntime-node (graceful binding patch) AND
  // onnxruntime-web (WASM). At runtime the worker prefers the native addon from
  // the per-platform @loreai/onnxruntime-<target> optionalDependency, falling
  // back to the shipped WASM (located via __LORE_NPM_WASM_PATHS__) for dist-only
  // installs (#763). sharp is stubbed by the plugin. See ort-npm-plugin.ts.
  plugins: [
    ortNpmDualPlugin({
      repoRoot,
      wasmPathsExpr:
        "globalThis.__LORE_NPM_WASM_PATHS__ || ONNX_ENV.wasm.wasmPaths",
    }),
  ],
  outfile: join(distDir, "embedding-worker.cjs"),
  sourcemap: false,
  minify: true,
  logLevel: "info",
  legalComments: "none",
  inject: [importMetaUrlShim],
  define: {
    "import.meta.url": "import_meta_url",
  },
});

// ---------------------------------------------------------------------------
// Embedding worker (ESM) — for the Bun ESM bundle
// ---------------------------------------------------------------------------
// The Bun ESM bundle resolves the worker via import.meta.url →
// ./embedding-worker.js (see core/src/embedding.ts:300-303).

await esbuild.build({
  entryPoints: [join(packageDir, "..", "core", "src", "embedding-worker.ts")],
  bundle: true,
  format: "esm",
  target: "esnext",
  platform: "node",
  conditions: ["bun"],
  external: ["bun:*", "node:*"],
  // Same dual-backend plugin as the CJS worker. @loreai/core is now INLINED
  // into index.bun.js (see that build above, #1027), so the opencode (Bun) path
  // spawns THIS worker (dist/embedding-worker.js), not core's — so it must also
  // prefer native ORT with a WASM fallback. (Confirmed: Bun dlopens the ORT
  // .node addon fine.) The dist-only WASM path (#763) is preserved by the
  // fallback branch.
  plugins: [
    ortNpmDualPlugin({
      repoRoot,
      wasmPathsExpr:
        "globalThis.__LORE_NPM_WASM_PATHS__ || ONNX_ENV.wasm.wasmPaths",
    }),
  ],
  outfile: join(distDir, "embedding-worker.js"),
  sourcemap: false,
  minify: true,
  logLevel: "info",
  legalComments: "none",
});

// ---------------------------------------------------------------------------
// Vector-search worker — separate CJS file next to index.cjs
// ---------------------------------------------------------------------------
// The vector-search read-worker pool (core/vector-pool.ts) spawns this via
// node:worker_threads. Tiny by design: SQLite driver (node:sqlite via the
// "node" condition) + sqlite-vec (external native extension) + the pure
// runVectorQuery logic. No ONNX/transformers, so no ort-web redirect or WASM.

await esbuild.build({
  entryPoints: [join(packageDir, "..", "core", "src", "vector-worker.ts")],
  bundle: true,
  format: "cjs",
  target: "node22",
  platform: "node",
  // Resolve #db/driver → driver.node.ts (node:sqlite)
  conditions: ["node"],
  external: ["node:*", "sqlite-vec"],
  outfile: join(distDir, "vector-worker.cjs"),
  sourcemap: false,
  minify: true,
  logLevel: "info",
  legalComments: "none",
  inject: [importMetaUrlShim],
  define: {
    "import.meta.url": "import_meta_url",
  },
});

// ---------------------------------------------------------------------------
// Vector-search worker (ESM) — for the Bun ESM bundle
// ---------------------------------------------------------------------------
// Resolved by the pool via import.meta.url → ./vector-worker.js under Bun.
// conditions: ["bun"] so #db/driver resolves to driver.bun.ts (bun:sqlite).

await esbuild.build({
  entryPoints: [join(packageDir, "..", "core", "src", "vector-worker.ts")],
  bundle: true,
  format: "esm",
  target: "esnext",
  platform: "node",
  conditions: ["bun"],
  external: ["bun:*", "node:*", "sqlite-vec"],
  outfile: join(distDir, "vector-worker.js"),
  sourcemap: false,
  minify: true,
  logLevel: "info",
  legalComments: "none",
});

// ---------------------------------------------------------------------------
// Ship onnxruntime-web WASM runtime next to the worker bundles
// ---------------------------------------------------------------------------
// The worker bundles redirect onnxruntime-node → onnxruntime-web (WASM). At
// runtime, embedding-worker.ts sets __LORE_NPM_WASM_PATHS__ to these sibling
// files so transformers.js loads the WASM locally instead of from the jsdelivr
// CDN (wrong variant + requires network). Must stay in sync with the `files`
// array in package.json and the runtime block in embedding-worker.ts.
//
// We ship the UNPATCHED ort-wasm-simd-threaded.mjs (unlike the SEA binary,
// which patches its pthread spawn to a no-op). This is safe ONLY because the
// worker forces numThreads=1 (embedding-worker.ts), so ort-web takes the
// single-thread path and never calls its pthread `new Worker(...)` — which
// would otherwise crash under Node, where the worker has no global `Worker`.
// If numThreads ever changes, patch the copied .mjs the way build-binary-sea
// does, or this becomes a latent crash.

const ortWebDir = findOrtWebDir(repoRoot);
for (const wasmFile of [
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
]) {
  copyFileSync(join(ortWebDir, "dist", wasmFile), join(distDir, wasmFile));
}

// ---------------------------------------------------------------------------
// Debug ID injection + sourcemap upload
// ---------------------------------------------------------------------------

// Inject debug IDs into the JS and sourcemap.
// skipSnippet: true — the IIFE snippet breaks ESM/CJS mixed output. The
// debug ID is instead registered in instrument.ts via the build-time
// __SENTRY_DEBUG_ID__ constant.
let debugId: string | undefined;

try {
  const result = await injectDebugId(jsPath, mapPath, { skipSnippet: true });
  debugId = result.debugId;
  console.log(`✓ Debug ID injected: ${debugId}`);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`⚠ Debug ID injection failed: ${msg}`);
}

// Replace the placeholder UUID with the real debug ID in the JS bundle.
// Both are 36-char UUIDs so sourcemap character positions stay valid.
if (debugId) {
  try {
    const content = readFileSync(jsPath, "utf-8");
    writeFileSync(jsPath, content.replaceAll(PLACEHOLDER_DEBUG_ID, debugId));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠ Debug ID placeholder replacement failed: ${msg}`);
  }
}

// Upload sourcemaps to Sentry if auth token is available.
// Gracefully skipped in local dev and fork PRs.
let uploaded = false;

if (process.env.SENTRY_AUTH_TOKEN) {
  console.log(`  Uploading sourcemaps to Sentry (release: ${cliVersion})...`);
  try {
    execSync(
      [
        "npx",
        "sentry",
        "sourcemap",
        "upload",
        "dist/",
        "--release",
        cliVersion,
        "--org",
        "byk",
        "--project",
        "loreai-gateway",
        "--url-prefix",
        "~/",
      ].join(" "),
      { cwd: packageDir, stdio: "inherit" },
    );
    uploaded = true;
    console.log("✓ Sourcemaps uploaded to Sentry");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠ Sourcemap upload failed: ${msg}`);
  }
} else {
  console.log("  No SENTRY_AUTH_TOKEN — skipping sourcemap upload");
}

// Delete .map files after successful upload — they shouldn't ship to users.
// Keep them on upload failure so a retry doesn't require a full rebuild.
if (uploaded) {
  try {
    unlinkSync(mapPath);
    console.log("✓ Sourcemap deleted (uploaded to Sentry)");
  } catch {
    // Ignore — file might already be gone
  }
}

// ---------------------------------------------------------------------------
// bin wrapper — dist/bin.cjs
// ---------------------------------------------------------------------------

const binScript = `#!/usr/bin/env node
// lore CLI — Node.js entry point
// Checks Node version, suppresses experimental warnings, runs CLI.
{
  const v = process.versions.node.split(".").map(Number);
  if (v[0] < 22 || (v[0] === 22 && v[1] < 16) || v[0] === 23) {
    console.error(
      "Error: lore requires Node.js 22.16 or later, except 23.x (found " +
        process.version +
        ").\\n\\n" +
        "Either upgrade Node.js, or install the standalone binary instead:\\n" +
        "  curl -fsSL https://lore.dev/install | bash\\n"
    );
    process.exit(1);
  }
}
{
  const _emit = process.emit;
  process.emit = function (name, ...args) {
    if (name === "warning") return false;
    return _emit.apply(this, [name, ...args]);
  };
}
if (process.argv[2] === "mcp" && process.argv.length === 3) {
  require("./mcp.cjs")
    .serveMcp(async () => require("./mcp-engine.cjs").startRecallEngine())
    .finally(() => process.exit());
} else require("./index.cjs").runCli().catch((e) => {
  if (e) console.error(e);
  process.exitCode = 1;
});
`;

writeFileSync(join(distDir, "bin.cjs"), binScript, { mode: 0o755 });

// ---------------------------------------------------------------------------
// Type declarations — dist/index.d.cts
// ---------------------------------------------------------------------------

const typeDeclarations = `/** Gateway configuration — loaded from environment variables with sensible defaults. */
export interface GatewayConfig {
  /** Port to listen on. Default: 3207. Env: LORE_LISTEN_PORT */
  port: number;
  /** True when the port was explicitly set via LORE_LISTEN_PORT or --port. */
  portExplicit: boolean;
  /**
   * Hosts to bind to. Default: ["127.0.0.1"].
   * Env: LORE_LISTEN_HOST (comma-separated for multiple addresses).
   */
  hosts: string[];
  /** Upstream Anthropic API URL. Default: "https://api.anthropic.com". Env: LORE_UPSTREAM_ANTHROPIC */
  upstreamAnthropic: string;
  /** Upstream OpenAI API URL. Default: "https://api.openai.com". Env: LORE_UPSTREAM_OPENAI */
  upstreamOpenAI: string;
  /** Idle timeout in seconds before triggering background work. Default: 60 */
  idleTimeoutSeconds: number;
  /** Whether to log requests. Default: false. Env: LORE_DEBUG */
  debug: boolean;
}

export interface StartOptions {
  port?: number;
  hosts?: string[];
  debug?: boolean;
  /** Suppress verbose banner (env vars, export hints). Used in embedded mode. */
  quiet?: boolean;
}

export interface GatewayHandle {
  config: GatewayConfig;
  port: number;
  /** Whether this process owns the server (started it). False when reusing an existing instance. */
  owned: boolean;
  /** Shut down the gateway. No-op when owned is false. */
  shutdown: () => Promise<void>;
}

/** Default port preference order when LORE_LISTEN_PORT is not set. */
export declare const DEFAULT_PORTS: readonly [3207, 5673];

/** The primary default port (first in the fallback chain). */
export declare const DEFAULT_PORT: 3207;

/** Load Lore gateway configuration from the environment. */
export declare function loadConfig(): GatewayConfig;

/**
 * Start the Lore gateway server.
 *
 * Prefer startGateway() for most use cases — it handles port fallback,
 * port file management, and existing-instance reuse automatically.
 */
export declare function startServer(config: GatewayConfig): Promise<{
  stop: () => Promise<void>;
  port: number;
  hosts: string[];
  /** Resolves when all bound servers are listening. */
  ready: Promise<void>;
}>;

/**
 * Start the gateway with port fallback, port file management, and
 * existing-instance detection. This is the recommended entry point
 * for plugins and programmatic use.
 */
export declare function startGateway(opts?: StartOptions): Promise<GatewayHandle>;

/**
 * Probe a running gateway at the given URL via its /health endpoint.
 * Returns true if the response is 2xx, false on any error or timeout.
 */
export declare function probeGateway(baseURL: string, timeoutMs?: number): Promise<boolean>;

/** Read the port file. Returns the port number or null if not found/invalid. */
export declare function readPortFile(): number | null;

/** Reset internal pipeline state (for testing). */
export declare function resetPipelineState(): Promise<void>;

/** CLI entry point — called by dist/bin.cjs. */
export declare function _cli(): Promise<void>;
`;

writeFileSync(join(distDir, "index.d.cts"), typeDeclarations);

console.log(`\n✓ @loreai/gateway npm bundle complete (v${cliVersion})`);
console.log(`  dist/index.cjs            — CJS bundle (Node.js, node:sqlite)`);
console.log(`  dist/index.bun.js         — ESM bundle (Bun, bun:sqlite)`);
console.log(`  dist/embedding-worker.cjs — embedding worker CJS (Node.js)`);
console.log(`  dist/embedding-worker.js  — embedding worker ESM (Bun)`);
console.log(`  dist/vector-worker.cjs    — vector-search worker CJS (Node.js)`);
console.log(`  dist/vector-worker.js     — vector-search worker ESM (Bun)`);
console.log(`  dist/ort-wasm-simd-threaded.{mjs,wasm} — ONNX WASM runtime`);
console.log(`  dist/mcp.cjs              — MCP server (loads mcp-engine.cjs)`);
console.log(`  dist/mcp-engine.cjs       — recall for the MCP server`);
console.log(`  dist/${TOKEN_TABLE_FILE}     — its token table`);
console.log(`  dist/bin.cjs              — CLI wrapper`);
console.log(`  dist/index.d.cts          — type declarations`);
