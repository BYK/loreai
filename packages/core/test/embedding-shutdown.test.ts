/**
 * Tests for embedding-worker shutdown (awaitWorkerShutdown).
 *
 * The real hazard: a worker can be inside a synchronous native ONNX call when
 * shutdown is requested. Terminating it from outside then aborts the whole
 * process, so the worker has to end itself once that call returns. The real
 * worker is exercised in a child process; the fakes cover the host's side.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { describe, test, expect, vi } from "vitest";
import { awaitWorkerShutdown } from "../src/embedding";
import type { WorkerInbound } from "../src/embedding-worker-types";

interface FakeOpts {
  /** Emit "exit" automatically (microtask) after a successful postMessage. */
  autoExit?: boolean;
  /** Throw from postMessage to simulate an already-dead worker. */
  throwOnPost?: boolean;
}

function makeFakeWorker(opts: FakeOpts = {}) {
  let exitCb: (() => void) | undefined;
  const calls = { posted: [] as WorkerInbound[], terminated: 0 };
  const worker = {
    on(_event: "exit", listener: () => void) {
      exitCb = listener;
      return worker;
    },
    postMessage(value: WorkerInbound) {
      if (opts.throwOnPost) throw new Error("worker already gone");
      calls.posted.push(value);
      if (opts.autoExit) queueMicrotask(() => exitCb?.());
    },
    async terminate() {
      calls.terminated++;
      // Real Worker.terminate() ends the thread (which fires "exit"); emulate.
      exitCb?.();
      return 0;
    },
  };
  return { worker, calls, emitExit: () => exitCb?.() };
}

const CHILD = fileURLToPath(
  new URL("./fixtures/embedding-shutdown/child.mjs", import.meta.url),
);

describe("awaitWorkerShutdown", () => {
  test.each([
    ["native", "inside a native inference call", 0],
    ["wasm", "inside a WASM inference call that never returns", 1],
    ["stall", "waiting on a model load that never settles", 0],
  ])(
    "exits a real worker without aborting the process: %s (%s)",
    async (mode, _description, exitCode) => {
      const child = spawn(process.execPath, [CHILD, mode], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      });
      const [stdout, stderr, [code, signal]] = await Promise.all([
        text(child.stdout),
        text(child.stderr),
        once(child, "exit"),
      ]);
      expect({ code, signal, stdout }, stderr).toEqual({
        code: 0,
        signal: null,
        stdout: `worker exited: ${exitCode}\n`,
      });
    },
  );

  test("resolves on cooperative exit without terminating", async () => {
    const { worker, calls } = makeFakeWorker({ autoExit: true });
    await awaitWorkerShutdown(worker, 1000, () => false);
    expect(calls.posted).toEqual([{ type: "shutdown" }]);
    expect(calls.terminated).toBe(0);
  });

  test("keeps waiting for a busy native worker instead of terminating it", async () => {
    const { worker, calls, emitExit } = makeFakeWorker(); // never auto-exits
    let settled = false;
    const shutdown = awaitWorkerShutdown(worker, 5, () => false).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.posted).toEqual([{ type: "shutdown" }]);
    expect(calls.terminated).toBe(0);
    expect(settled).toBe(false);

    emitExit();
    await shutdown;
    expect(calls.terminated).toBe(0);
  });

  test("terminates a busy WASM worker before the deadline", async () => {
    const { worker, calls } = makeFakeWorker(); // never auto-exits
    let isWasm = false;
    const shutdown = awaitWorkerShutdown(worker, 100, () => isWasm);
    isWasm = true; // the backend can be reported after shutdown started
    await shutdown;
    expect(calls.posted).toEqual([{ type: "shutdown" }]);
    expect(calls.terminated).toBe(1);
  });

  test("confirms termination when postMessage throws", async () => {
    const { worker, calls } = makeFakeWorker({ throwOnPost: true });
    const terminateSpy = vi.spyOn(worker, "terminate");
    await awaitWorkerShutdown(worker, 1000, () => false);
    expect(calls.terminated).toBe(1);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  test("rejects when forced termination cannot be confirmed", async () => {
    const { worker } = makeFakeWorker({ throwOnPost: true });
    vi.spyOn(worker, "terminate").mockRejectedValue(
      new Error("terminate boom"),
    );

    await expect(
      awaitWorkerShutdown(worker, 1000, () => false),
    ).rejects.toThrow("embedding worker termination was not confirmed");
  });
});
