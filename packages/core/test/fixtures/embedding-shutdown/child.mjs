/**
 * Shuts the real embedding worker down while it is busy, in a process of its
 * own: when the worker is torn down inside a native call the whole process
 * aborts, which no in-process assertion could observe.
 */
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { awaitWorkerShutdown } from "../../../src/embedding/contract.ts";

const mode = process.argv[2];
const worker = new Worker(
  new URL("../../../src/embedding-worker.ts", import.meta.url),
  {
    execArgv: ["--import", new URL("./transformers-stub.mjs", import.meta.url).href],
    workerData: {
      modelId: "test/model",
      dimensions: 4,
      testMode: mode,
      testRequireFrom: fileURLToPath(import.meta.url),
    },
  },
);
const messages = [];
let onStarted;
const started = new Promise((resolve) => (onStarted = resolve));
worker.on("message", (message) => {
  messages.push(message.type);
  if (message.type === "started") onStarted();
});
await once(worker, "online");
worker.postMessage({
  type: "embed",
  id: 1,
  texts: ["text"],
  inputType: "document",
  priority: "normal",
});
if (mode !== "stall") await started;
let exitCode;
worker.on("exit", (code) => (exitCode = code));
await awaitWorkerShutdown(worker, 20, () =>
  messages.includes("using-wasm"),
);
console.log(`worker exited: ${exitCode}`);
