import { describe, expect, it } from "vitest";
import type { Part, RunnerEvent, Thread } from "../messages";
import { apply, createView } from "../view";

const sender = { type: "agent", account: "dana", name: "codex" } as const;
const hello: RunnerEvent = {
  type: "hello",
  contract: 1,
  stream: "s",
  runner: { id: "r", name: "Laptop" },
  agents: [],
};
const caughtUp: RunnerEvent = { type: "caught_up", thread: "t" };
const thread = (
  state: Thread["state"],
  more: Partial<Thread> = {},
): RunnerEvent => ({
  type: "thread",
  thread: {
    id: "t",
    title: "T",
    project: "p",
    folder: "/p",
    agent: "codex",
    state,
    active: 1,
    ...more,
  },
});
const record = (seq: number, id: string, parts: Part[]): RunnerEvent => ({
  type: "record",
  seq,
  record: {
    v: 1,
    id,
    thread: "t",
    project: "p",
    sender,
    source: { harness: "codex" },
    parts,
  },
});
const draft = (
  id: string,
  part: number,
  change: { set: Part } | { append: string },
): RunnerEvent => ({
  type: "draft",
  thread: "t",
  record: id,
  sender,
  part,
  ...change,
});
const text: Part = { type: "text", text: "Hi" };
const call: Part = { type: "call", call: "c", tool: "run", input: "" };
const request: RunnerEvent = {
  type: "request",
  thread: "t",
  request: {
    id: "q",
    kind: "permission",
    call: "c",
    title: "Run it",
    choices: [],
  },
};
const closed: RunnerEvent = {
  type: "request_closed",
  thread: "t",
  request: "q",
  outcome: "answered",
};
const failed = { code: "crashed", text: "It broke." } as const;

/** What is wrong with the last event, after events that are all fine. */
function check(...events: RunnerEvent[]): string[] {
  const view = createView();
  const results = events.map((event) => apply(view, event));
  expect(results.slice(0, -1).flat()).toEqual([]);
  return results.at(-1) ?? [];
}

describe("apply reports each broken rule", () => {
  const broken: [string, RunnerEvent[], RegExp][] = [
    ["an event before hello", [thread("idle")], /before hello/],
    [
      "a gap in the numbers",
      [hello, record(1, "a", [text]), record(3, "b", [text])],
      /record 3 came after record 1/,
    ],
    [
      "the same record twice",
      [hello, record(1, "a", [text]), record(2, "a", [text])],
      /came twice/,
    ],
    [
      "an output without its call",
      [
        hello,
        record(1, "a", [text]),
        record(2, "b", [{ type: "output", call: "c", text: "" }]),
      ],
      /output for unknown call c/,
    ],
    [
      "a draft of a finished record",
      [hello, record(1, "a", [text]), draft("a", 0, { set: text })],
      /draft for finished record a/,
    ],
    [
      "a draft that skips a part",
      [hello, draft("a", 1, { set: text })],
      /skips to part 1/,
    ],
    [
      "text added to a part without text",
      [hello, draft("a", 0, { set: call }), draft("a", 0, { append: "x" })],
      /adds text to part 0/,
    ],
    ["a request without its call", [hello, request], /unknown call c/],
    ["closing a request that isn't open", [hello, closed], /was not open/],
    [
      "a turn that ends in the middle of a message",
      [hello, caughtUp, draft("a", 0, { set: text }), thread("idle")],
      /a message is unfinished/,
    ],
    [
      "waiting for nothing",
      [hello, caughtUp, thread("waiting")],
      /waiting with 0 open requests/,
    ],
    [
      "running with an open request",
      [hello, caughtUp, record(1, "a", [call]), request, thread("running")],
      /running with 1 open requests/,
    ],
    [
      "failing without a reason",
      [hello, caughtUp, thread("failed")],
      /error is there exactly when/,
    ],
    [
      "a reason without failing",
      [hello, caughtUp, thread("idle", { error: failed })],
      /error is there exactly when/,
    ],
  ];
  it.each(broken)("%s", (_, events, message) => {
    const wrong = check(...events);
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toMatch(message);
  });
});

it("accepts a whole turn with a permission", () => {
  const events = [
    hello,
    caughtUp,
    thread("running"),
    draft("a", 0, { set: text }),
    draft("a", 0, { append: " there" }),
    draft("a", 1, { set: call }),
    record(1, "a", [text, call]),
    request,
    thread("waiting"),
    closed,
    thread("running"),
    record(2, "b", [{ type: "output", call: "c", text: "ok" }]),
    thread("idle"),
    thread("failed", { error: failed }),
  ];
  expect(check(...events)).toEqual([]);
});
