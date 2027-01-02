import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppCommand, Reply, RunnerEvent } from "../messages";
import { parseRecording, StandInRunner } from "../stand-in";
import { serve } from "../serve";
import { apply, createView, disconnect, type View } from "../view";

const recording = parseRecording(
  fs.readFileSync(
    new URL("../recordings/login-links.jsonl", import.meta.url),
    "utf8",
  ),
);

/** A screen: keeps what it was told, and complains about broken rules. */
class App {
  view: View = createView();
  wrong: string[] = [];
  events: RunnerEvent[] = [];
  private connection!: { stream: string; close: () => void };
  private commands = 0;

  constructor(
    private readonly runner: StandInRunner,
    private readonly name = "app",
  ) {
    this.connect();
  }
  connect(): void {
    this.connection = this.runner.connect((event) => {
      this.events.push(event);
      // Through JSON, as over a real connection.
      this.wrong.push(...apply(this.view, JSON.parse(JSON.stringify(event))));
    });
  }
  disconnect(): void {
    this.connection.close();
    disconnect(this.view);
  }
  // oxlint-disable-next-line typescript/no-explicit-any -- also sends nonsense
  do(command: any, id = `${this.name}-${++this.commands}`): Reply {
    return this.runner.handle(this.connection.stream, { id, ...command });
  }
  thread(id = "t") {
    return this.view.threads.get(id)!;
  }
  text(id = "t"): string[] {
    return this.thread(id).records.flatMap((record) =>
      record.parts.map((part) => `${record.sender.type} ${part.type}`),
    );
  }
  start(more: object = {}): Reply {
    return this.do({
      type: "start",
      thread: "t",
      project: "login-demo",
      folder: "/home/dana/login-demo",
      agent: "claude-code",
      record: "first",
      parts: [{ type: "text", text: "Make login links expire." }],
      ...more,
    });
  }
  /** Says yes, or picks the first choice, until the turn ends. */
  playToEnd(id = "t"): void {
    for (let round = 0; round < 20; round++) {
      vi.advanceTimersByTime(60_000);
      const request = [...this.thread(id).requests.values()][0];
      if (!request) return;
      this.do({
        type: "answer",
        thread: id,
        request: request.id,
        ...(request.kind === "permission"
          ? { choice: request.choices[0]?.id }
          : { answers: { question_0: { choices: ["Offer a new link"] } } }),
      });
    }
    throw new Error("the turn never ended");
  }
}

let runner: StandInRunner;
let app: App;
const refused = (reply: Reply) => (reply.ok ? "ok" : reply.problem.code);

beforeEach(() => {
  vi.useFakeTimers();
  runner = new StandInRunner({ recording, account: "dana" });
  app = new App(runner);
});
afterEach(() => {
  expect(app.wrong).toEqual([]);
  runner.dispose();
  vi.useRealTimers();
});

describe("the recording", () => {
  it("follows the contract itself", () => {
    const view = createView();
    const wrong = recording.flatMap((line) =>
      line.out ? apply(view, line.out) : [],
    );
    expect(wrong).toEqual([]);
    const thread = view.threads.get("login-links")!;
    expect(thread.thread?.state).toBe("idle");
    expect(thread.drafts.size).toBe(0);
    expect(thread.requests.size).toBe(0);
  });

  it("has every kind of moment that a screen must show", () => {
    const parts = recording.flatMap((line) =>
      line.out?.type === "record" ? line.out.record.parts : [],
    );
    expect(new Set(parts.map((part) => part.type))).toEqual(
      new Set(["text", "thinking", "call", "output", "answer", "end"]),
    );
    expect(
      parts.filter((part) => part.type === "call" && part.changes),
    ).toHaveLength(2);
    const requests = recording.flatMap((line) =>
      line.out?.type === "request" ? line.out.request.kind : [],
    );
    expect(requests).toContain("question");
    expect(requests).toContain("permission");
  });
});

describe("playing a thread", () => {
  it("plays all four turns, and ends up with the recorded words", () => {
    app.do({ type: "open", thread: "t" });
    expect(refused(app.start())).toBe("ok");
    app.do({ type: "open", thread: "t" });
    app.playToEnd();
    for (const agent of [undefined, undefined, "codex"]) {
      const reply = app.do({
        type: "send",
        thread: "t",
        record: `message-${agent}-${Math.random()}`,
        parts: [{ type: "text", text: "Go on." }],
        ...(agent ? { agent } : {}),
      });
      expect(refused(reply)).toBe("ok");
      app.playToEnd();
    }
    const words = (records: { sender: object; parts: object[] }[]) =>
      records
        .filter((r) => (r.sender as { type: string }).type === "agent")
        .map((r) => r.parts);
    const recorded = recording.flatMap((line) =>
      line.out?.type === "record" ? [line.out.record] : [],
    );
    expect(words(app.thread().records)).toEqual(words(recorded));
    expect(app.thread().thread?.agent).toBe("codex");
    const harnesses = app.thread().records.map((r) => r.source.harness);
    expect(new Set(harnesses)).toEqual(
      new Set(["lore", "claude-code", "codex"]),
    );
  });

  it("waits for a person, and shows their answer as theirs", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    vi.advanceTimersByTime(600_000);
    expect(app.thread().thread?.state).toBe("waiting");
    const [request] = app.thread().requests.values();
    expect(request?.kind).toBe("question");
    app.do({
      type: "answer",
      thread: "t",
      request: request?.id,
      answers: { question_0: { choices: [], text: "Ask support" } },
    });
    const answer = app.thread().records.at(-1);
    expect(answer?.sender).toEqual({ type: "person", account: "dana" });
    expect(answer?.parts).toEqual([
      { type: "answer", call: "toolu_3", text: "Ask support" },
    ]);
  });

  it("ends the turn politely after a no", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    vi.advanceTimersByTime(60_000);
    const answer = (more: object) => {
      const [request] = app.thread().requests.values();
      app.do({ type: "answer", thread: "t", request: request?.id, ...more });
      vi.advanceTimersByTime(60_000);
    };
    answer({ answers: { question_0: { choices: ["Just an error"] } } });
    answer({ choice: "reject" });
    expect(app.thread().thread?.state).toBe("idle");
    expect(app.text().slice(-3)).toEqual([
      "person answer",
      "agent output",
      "agent text",
    ]);
  });
});

describe("stopping", () => {
  const longText = () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    app.playToEnd();
    for (const record of ["second", "third"]) {
      app.playToEnd();
      app.do({
        type: "send",
        thread: "t",
        record,
        parts: [{ type: "text", text: "Explain it." }],
      });
    }
    vi.advanceTimersByTime(1_000);
  };

  it("keeps the words that were already on the screen", () => {
    longText();
    const [draft] = app.thread().drafts.values();
    const seen = structuredClone(draft!);
    expect(seen.parts).toHaveLength(1);
    app.do({ type: "stop", thread: "t" });
    const records = app.thread().records;
    expect(records.at(-2)?.id).toBe(seen.id);
    expect(records.at(-2)?.parts).toEqual(seen.parts);
    expect(records.at(-1)?.parts).toEqual([{ type: "end", reason: "stopped" }]);
    expect(app.thread().thread?.state).toBe("idle");
    const count = app.events.length;
    vi.advanceTimersByTime(60_000);
    expect(app.events).toHaveLength(count);
  });

  it("leaves nothing of the old turn running under the next one", () => {
    longText();
    app.do({ type: "stop", thread: "t" });
    app.do({
      type: "send",
      thread: "t",
      record: "next",
      parts: [{ type: "text", text: "Go on." }],
    });
    expect(vi.getTimerCount()).toBe(1);
  });

  it("withdraws an open question, and refuses a late answer to it", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    vi.advanceTimersByTime(60_000);
    const [request] = app.thread().requests.values();
    app.do({ type: "stop", thread: "t" });
    expect(app.thread().requests.size).toBe(0);
    const late = app.do({
      type: "answer",
      thread: "t",
      request: request?.id,
      answers: { question_0: { choices: ["Just an error"] } },
    });
    expect(refused(late)).toBe("already_answered");
  });

  it("does nothing when nothing runs", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    app.playToEnd();
    const count = app.events.length;
    expect(refused(app.do({ type: "stop", thread: "t" }))).toBe("ok");
    expect(app.events).toHaveLength(count);
  });
});

describe("losing the connection", () => {
  it("catches up in the middle of a message without gaps or repeats", () => {
    const watcher = new App(runner, "watcher");
    app.start();
    for (const one of [app, watcher]) one.do({ type: "open", thread: "t" });
    app.playToEnd();
    app.do({
      type: "send",
      thread: "t",
      record: "second",
      parts: [{ type: "text", text: "Go on." }],
    });
    vi.advanceTimersByTime(40);
    expect(app.thread().drafts.size).toBe(1);
    const { seq } = app.thread();
    app.disconnect();
    vi.advanceTimersByTime(35);
    app.connect();
    app.do({ type: "open", thread: "t", after: seq });
    expect([...app.thread().drafts]).toEqual([...watcher.thread().drafts]);
    app.playToEnd();
    expect(app.thread().records).toEqual(watcher.thread().records);
    expect(watcher.wrong).toEqual([]);
  });

  it("shows an open question again after a reload", () => {
    app.start();
    vi.advanceTimersByTime(60_000);
    const late = new App(runner, "late");
    expect(late.thread().thread?.state).toBe("waiting");
    expect(late.thread().records).toEqual([]);
    late.do({ type: "open", thread: "t" });
    expect(late.thread().requests.size).toBe(1);
    expect(late.thread().records.length).toBeGreaterThan(2);
    expect(late.wrong).toEqual([]);
  });

  it("sends only the last 200 records of a long thread", () => {
    app.start();

    for (let n = 0; n < 250; n++)
      app.do({
        type: "send",
        thread: "t",
        record: `steer-${n}`,
        parts: [{ type: "text", text: `${n}` }],
      });
    app.do({ type: "open", thread: "t" });
    const caughtUp = app.events.find((event) => event.type === "caught_up");
    expect(app.thread().records).toHaveLength(200);
    expect(caughtUp).toMatchObject({ first: 52 });
    expect(app.thread().seq).toBe(251);
  });
});

describe("two screens and repeated commands", () => {
  it("lets the first answer win", () => {
    const phone = new App(runner, "phone");
    app.start();
    for (const one of [app, phone]) one.do({ type: "open", thread: "t" });
    vi.advanceTimersByTime(60_000);
    const [request] = app.thread().requests.values();
    const answer = (choice: string) => ({
      type: "answer",
      thread: "t",
      request: request?.id,
      answers: { question_0: { choices: [choice] } },
    });
    expect(refused(phone.do(answer("Just an error")))).toBe("ok");
    expect(app.thread().requests.size).toBe(0);
    expect(refused(app.do(answer("Offer a new link")))).toBe(
      "already_answered",
    );
    expect(phone.wrong).toEqual([]);
  });

  it("runs a repeated command once and gives the same reply", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    app.playToEnd();
    const message = {
      type: "send",
      thread: "t",
      record: "again",
      parts: [{ type: "text", text: "Go on." }],
    };
    const first = app.do(message, "same");
    const second = app.do(message, "same");
    // An app that forgot the command still has the message's own id.
    const third = app.do(message, "other");
    expect([first, second, third].map(refused)).toEqual(["ok", "ok", "ok"]);
    const sent = app.thread().records.filter((r) => r.id === "again");
    expect(sent).toHaveLength(1);
  });

  it("does not call a repeated answer a late one", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    vi.advanceTimersByTime(60_000);
    const [request] = app.thread().requests.values();
    const answer = {
      type: "answer",
      thread: "t",
      request: request?.id,
      answers: { question_0: { choices: ["Just an error"] } },
    };
    expect(refused(app.do(answer, "same"))).toBe("ok");
    expect(refused(app.do(answer, "same"))).toBe("ok");
    expect(app.text().filter((text) => text === "person answer")).toEqual([
      "person answer",
    ]);
  });

  it("takes a message in the middle of a turn, but no change of agent", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    vi.advanceTimersByTime(300);
    const send = (more: object) =>
      app.do({
        type: "send",
        thread: "t",
        record: "steer",
        parts: [{ type: "text", text: "Keep it short." }],
        ...more,
      });
    expect(refused(send({ agent: "codex" }))).toBe("busy");
    expect(refused(send({}))).toBe("ok");
    expect(app.thread().records.at(-1)?.id).toBe("steer");
    expect(app.thread().thread?.state).toBe("running");
  });
});

describe("side threads and closing", () => {
  it("says where a side thread came from, and allows only one level", () => {
    app.start();

    const from = { thread: "t", record: "first", quote: "login links" };
    expect(refused(app.start({ thread: "side", record: "ask", from }))).toBe(
      "ok",
    );
    expect(app.thread("side").thread).toMatchObject({ id: "side", from });
    expect(app.thread("side").thread?.session).toBeTruthy();
    const nested = { ...from, thread: "side", record: "ask" };
    expect(
      refused(app.start({ thread: "deep", record: "x", from: nested })),
    ).toBe("unsupported");
    app.do({ type: "open", thread: "side" });
    app.playToEnd("side");
    expect(app.text("side")).toEqual(["person text", "agent text"]);
  });

  it("takes no message after closing, and can still be read", () => {
    app.start();
    app.do({ type: "open", thread: "t" });
    app.do({ type: "close", thread: "t" });
    expect(app.thread().thread?.state).toBe("closed");
    const reply = app.do({
      type: "send",
      thread: "t",
      record: "late",
      parts: [{ type: "text", text: "Hello?" }],
    });
    expect(refused(reply)).toBe("closed");
  });
});

it("refuses nonsense without breaking", () => {
  const codes = [
    app.do({ type: "dance", thread: "t" }),
    app.do({ type: "stop", thread: "nope" }),
    app.do({ type: "stop" }),
    app.do({ type: "start", thread: "x" }),
    app.start({ agent: "other" }),
  ].map(refused);
  expect(codes).toEqual([
    "bad_request",
    "unknown_thread",
    "bad_request",
    "bad_request",
    "agent_missing",
  ]);
  expect(app.view.threads.size).toBe(0);
});

it("starts with one finished, one waiting and one failed example", () => {
  runner = new StandInRunner({ recording, examples: true });
  app = new App(runner);
  const states = [...app.view.threads.values()].map((t) => t.thread?.state);
  expect(states).toEqual(["idle", "waiting", "failed"]);
  for (const id of app.view.threads.keys())
    app.do({ type: "open", thread: id });
  expect(app.thread("example-failed").records.at(-1)?.parts).toEqual([
    { type: "end", reason: "failed" },
  ]);
});

it("does the same over HTTP", async () => {
  vi.useRealTimers();
  const server = await serve({ port: 0, pace: 0 });
  try {
    const response = await fetch(`${server.url}/api/v1/runner/events`);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream());
    const view = createView();
    const wrong: string[] = [];
    const post = async (command: AppCommand) =>
      (
        await fetch(
          `${server.url}/api/v1/runner/commands?stream=${view.stream}`,
          { method: "POST", body: JSON.stringify(command) },
        )
      ).json();
    let buffer = "";
    for await (const chunk of reader) {
      buffer += chunk;
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const event = JSON.parse(block.slice("data: ".length)) as RunnerEvent;
        wrong.push(...apply(view, event));
        if (event.type === "thread" && event.thread.id === "example-failed")
          if (!view.threads.get("example-done")?.caughtUp)
            expect(
              await post({ id: "1", type: "open", thread: "example-done" }),
            ).toEqual({ id: "1", ok: true });
      }
      if (view.threads.get("example-done")?.caughtUp) break;
    }
    expect(wrong).toEqual([]);
    expect(view.threads.get("example-done")?.records.length).toBeGreaterThan(8);
  } finally {
    server.close();
  }
});
