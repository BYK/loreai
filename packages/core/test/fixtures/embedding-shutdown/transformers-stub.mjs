/**
 * Preloaded into the real embedding worker in place of
 * `@huggingface/transformers`, so the worker's shutdown protocol can be driven
 * deterministically and without a model download.
 *
 *   native: inference is one long, synchronous native ONNX Runtime call.
 *   wasm:   inference is one endless synchronous call that, like WASM, can be
 *           interrupted; the npm bundle's WASM marker selects that backend.
 *   stall:  model loading never settles, like a hung download.
 */
import { createRequire, registerHooks } from "node:module";
import { workerData } from "node:worker_threads";

const STUB_URL = "lore-test:transformers";

registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@huggingface/transformers"
      ? { url: STUB_URL, shortCircuit: true }
      : next(specifier, context),
  load: (url, context, next) =>
    url === STUB_URL
      ? {
          format: "module",
          shortCircuit: true,
          source: `
            export const env = {};
            export const pipeline = globalThis.__loreTestPipeline;
            export const layer_norm = (tensor) => tensor;
          `,
        }
      : next(url, context),
});

/** Minimal protobuf writer: enough for a one-node ONNX graph. */
const varint = (value) => {
  const out = [];
  let rest = value;
  while (rest > 127) {
    out.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  return Buffer.from([...out, rest]);
};
const int = (field, value) =>
  Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field, value) => {
  const body = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
};
const message = (field, ...parts) => bytes(field, Buffer.concat(parts));

/** ONNX model computing `y = x @ x` for a square float matrix. */
function matMulModel(size) {
  const FLOAT = 1;
  const value = (field, name) =>
    message(
      field,
      bytes(1, name),
      message(
        2,
        message(
          1,
          int(1, FLOAT),
          message(2, message(1, int(1, size)), message(1, int(1, size))),
        ),
      ),
    );
  return Buffer.concat([
    int(1, 8), // ir_version
    message(
      7, // graph
      message(1, bytes(1, "x"), bytes(1, "x"), bytes(2, "y"), bytes(4, "MatMul")),
      bytes(2, "g"),
      value(11, "x"),
      value(12, "y"),
    ),
    message(8, int(2, 13)), // opset_import
  ]);
}

async function nativePipeline() {
  const ort = createRequire(workerData.testRequireFrom)("onnxruntime-node");
  const size = 3000;
  const session = await ort.InferenceSession.create(matMulModel(size), {
    intraOpNumThreads: 1,
  });
  const x = new ort.Tensor(
    "float32",
    new Float32Array(size * size).fill(0.5),
    [size, size],
  );
  return async () => {
    await session.run({ x });
    const tensor = { dims: [1, 4], data: new Float32Array(4).fill(0.5) };
    return Object.assign(tensor, { normalize: () => tensor });
  };
}

const pipelines = {
  native: nativePipeline,
  wasm: async () => async () => {
    for (;;);
  },
  stall: () => new Promise(() => setInterval(() => {}, 1_000)),
};
globalThis.__loreTestPipeline = pipelines[workerData.testMode];
if (workerData.testMode === "wasm") {
  globalThis.__LORE_NPM_WASM_PATHS__ = {};
}
