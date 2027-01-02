/**
 * Makes recordings/login-links.jsonl from what the two connectors really sent.
 *
 *   pnpm exec tsx contracts/runner/make-recording.ts
 *
 * The inputs in recordings/connectors/ are ACP messages between a small client
 * and claude-agent-acp 0.120.1, then codex-acp 2.18.0, working on the same
 * folder. The programs were real and the model was a script, so the words are
 * invented and everything around them is not. Each input next to the output is
 * also an example of what the real runner has to translate.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  AgentId,
  AppCommand,
  Change,
  Part,
  QuestionRequest,
  RunnerEvent,
  Sender,
  SessionRecord,
  Thread,
  ThreadState,
} from "./messages";

const here = (name: string) =>
  fileURLToPath(new URL(`./recordings/${name}`, import.meta.url));
const START = Date.UTC(2027, 0, 4, 9, 0, 0);
const DANA: Sender = { type: "person", account: "dana" };

// oxlint-disable-next-line typescript/no-explicit-any -- raw ACP traffic
type Raw = any;
interface RawLine {
  t: number;
  dir: "in" | "out";
  m: Raw;
}

const lines: string[] = [];
let now = 0;
let seq = 0;
let last: string | undefined;
let ids = 0;
const nextId = (kind: string) => `${kind}-${String(++ids).padStart(2, "0")}`;

const thread: Thread = {
  id: "login-links",
  title: "Make login links expire",
  project: "login-demo",
  folder: "/home/dana/login-demo",
  agent: "claude-code",
  state: "idle",
  active: START,
};

const write = (line: object) =>
  lines.push(JSON.stringify({ at: now, ...line }));
const out = (event: RunnerEvent) => write({ out: event });
const command = (value: Raw) =>
  write({ in: { id: nextId("command"), ...value } as AppCommand });

function setState(state: ThreadState): void {
  thread.state = state;
  thread.active = START + now;
  out({ type: "thread", thread: { ...thread } });
}

function save(
  id: string,
  sender: Sender,
  parts: Part[],
  harness: string,
  entry?: string,
): void {
  const record: SessionRecord = {
    v: 1,
    id,
    thread: thread.id,
    project: thread.project,
    at: START + now,
    ...(last ? { after: last } : {}),
    sender,
    source: {
      harness,
      ...(harness !== "lore" && thread.session
        ? { session: thread.session }
        : {}),
      ...(entry ? { entry } : {}),
    },
    parts,
  };
  last = id;
  out({ type: "record", seq: ++seq, record });
}

/** Both agents report an edit as a list of changes beside the call. */
function changesOf(update: Raw): Change[] {
  return (update.content ?? [])
    .filter((item: Raw) => item.type === "diff")
    .map((item: Raw) => ({
      path: item.path,
      ...(item.oldText == null ? {} : { before: item.oldText }),
      after: item.newText,
    }));
}

/** Codex sends no input for an edit, and only the paths for a read. */
function inputOf(update: Raw): string {
  if (changesOf(update).length) return "";
  const input = update.rawInput ?? {};
  if (Object.keys(input).length) return JSON.stringify(input);
  const paths = (update.locations ?? []).map((item: Raw) => item.path);
  return paths.length ? JSON.stringify({ paths }) : "";
}

function translate(agent: AgentId, file: string): void {
  const offset = now + (now ? 2_000 : 0);
  const raw = fs
    .readFileSync(here(`connectors/${file}`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as RawLine);
  const sender: Sender = { type: "agent", account: "dana", name: agent };

  // The message being written, and the calls and outputs that go with it.
  let message: { id: string; entry?: string; parts: Part[] } | null = null;
  const calls = new Map<string, Raw>();
  const outputs = new Map<string, { id: string; text: string }>();
  const requests = new Map<number, Raw>();
  let prompt: number | null = null;
  let stopped = false;

  const finish = () => {
    if (message?.parts.length)
      save(message.id, sender, message.parts, agent, message.entry);
    message = null;
  };
  const set = (part: number, value: Part) => {
    message ??= { id: nextId("record"), parts: [] };
    message.parts[part] = value;
    out({
      type: "draft",
      thread: thread.id,
      record: message.id,
      sender,
      part,
      set: value,
    });
  };
  const say = (type: "text" | "thinking", text: string, entry?: string) => {
    message ??= { id: nextId("record"), entry, parts: [] };
    const index = message.parts.length - 1;
    const part = message.parts[index];
    if (part?.type !== type) {
      const first = text.trimStart();
      if (first) set(index + 1, { type, text: first });
      return;
    }
    message.parts[index] = { type, text: part.text + text };
    out({
      type: "draft",
      thread: thread.id,
      record: message.id,
      sender,
      part: index,
      append: text,
    });
  };
  /** Once a call's input is known, the message around it is finished. */
  const call = (update: Raw) => {
    const before = calls.get(update.toolCallId);
    const known = { ...before, ...update };
    calls.set(update.toolCallId, known);
    message ??= { id: nextId("record"), parts: [] };
    const at = message.parts.findIndex(
      (part) => part.type === "call" && part.call === update.toolCallId,
    );
    const changes = changesOf(known);
    set(at < 0 ? message.parts.length : at, {
      type: "call",
      call: update.toolCallId,
      tool: known.name ?? known.kind,
      title: known.title,
      input: inputOf(known),
      ...(changes.length ? { changes } : {}),
    });
    // Claude Code announces a call first and sends its input a moment later.
    if (agent === "codex" || Object.keys(known.rawInput ?? {}).length) {
      known.done = true;
      finish();
    }
  };
  const result = (update: Raw) => {
    const id = update.toolCallId;
    const delta = update._meta?.terminal_output_delta?.data;
    if (delta) {
      const open = outputs.get(id);
      if (open) {
        open.text += delta;
        out({
          type: "draft",
          thread: thread.id,
          record: open.id,
          sender,
          part: 0,
          append: delta,
        });
      } else {
        const text = delta.trimStart();
        const record = nextId("record");
        outputs.set(id, { id: record, text });
        out({
          type: "draft",
          thread: thread.id,
          record,
          sender,
          part: 0,
          set: { type: "output", call: id, text },
        });
      }
    }
    if (update.status !== "completed" && update.status !== "failed") return;
    const text =
      typeof update.rawOutput === "string"
        ? update.rawOutput
        : (outputs.get(id)?.text ?? "");
    save(
      outputs.get(id)?.id ?? nextId("record"),
      sender,
      [
        {
          type: "output",
          call: id,
          text,
          ...(update.status === "failed" ? { error: true } : {}),
        },
      ],
      agent,
    );
  };

  for (const { t, dir, m } of raw) {
    now = offset + t;
    const update = m.params?.update;
    if (dir === "out" && m.method === "session/prompt") {
      const record = nextId("record");
      const parts: Part[] = [{ type: "text", text: m.params.prompt[0].text }];
      if (seq === 0) {
        command({
          type: "start",
          thread: thread.id,
          project: thread.project,
          folder: thread.folder,
          agent,
          record,
          parts,
        });
        setState("starting");
      } else {
        command({
          type: "send",
          thread: thread.id,
          record,
          parts,
          ...(agent === thread.agent ? {} : { agent }),
        });
      }
      thread.agent = agent;
      thread.session = m.params.sessionId;
      save(record, DANA, parts, "lore");
      setState("running");
      prompt = m.id;
      stopped = false;
    } else if (dir === "out" && m.method === "_session/steering") {
      const record = nextId("record");
      const parts: Part[] = [{ type: "text", text: m.params.prompt[0].text }];
      command({ type: "send", thread: thread.id, record, parts });
      save(record, DANA, parts, "lore");
    } else if (dir === "out" && m.method === "session/cancel") {
      command({ type: "stop", thread: thread.id });
      stopped = true;
    } else if (m.method === "session/request_permission") {
      const id = nextId("request");
      requests.set(m.id, { id, call: m.params.toolCall.toolCallId, m });
      out({
        type: "request",
        thread: thread.id,
        request: {
          id,
          kind: "permission",
          call: m.params.toolCall.toolCallId,
          title: m.params.toolCall.title,
          choices: m.params.options.map((option: Raw) => ({
            id: option.optionId,
            label: option.name,
            effect: option.kind.replace("_once", ""),
          })),
        },
      });
      setState("waiting");
    } else if (m.method === "elicitation/create") {
      const id = nextId("request");
      const fields = Object.entries<Raw>(m.params.requestedSchema.properties);
      const questions: QuestionRequest["questions"] = fields
        .filter(([key]) => !key.endsWith("_custom"))
        .map(([key, field]) => ({
          id: key,
          text: m.params.message,
          choices: (field.oneOf ?? field.items?.anyOf ?? []).map(
            (option: Raw) => ({
              id: option.const,
              label: option.title,
              detail: option.description,
            }),
          ),
          many: field.type === "array",
          write: fields.some(([other]) => other === `${key}_custom`),
        }));
      requests.set(m.id, { id, call: m.params.toolCallId, m });
      out({
        type: "request",
        thread: thread.id,
        request: { id, kind: "question", call: m.params.toolCallId, questions },
      });
      setState("waiting");
    } else if (dir === "out" && m.result && requests.has(m.id)) {
      const request = requests.get(m.id);
      const choice = m.result.outcome?.optionId;
      const answers = Object.entries<Raw>(m.result.content ?? {});
      command({
        type: "answer",
        thread: thread.id,
        request: request.id,
        ...(choice
          ? { choice }
          : {
              answers: Object.fromEntries(
                answers.map(([key, value]) => [key, { choices: [value] }]),
              ),
            }),
      });
      const text = choice
        ? request.m.params.options.find((o: Raw) => o.optionId === choice).name
        : answers.map(([, value]) => value).join("\n");
      save(
        nextId("record"),
        DANA,
        [{ type: "answer", call: request.call, text }],
        "lore",
      );
      out({
        type: "request_closed",
        thread: thread.id,
        request: request.id,
        outcome: "answered",
      });
      setState("running");
    } else if (dir === "in" && m.id === prompt && m.result) {
      finish();
      if (stopped)
        save(
          nextId("record"),
          DANA,
          [{ type: "end", reason: "stopped" }],
          "lore",
        );
      setState("idle");
      prompt = null;
    } else if (
      update?.sessionUpdate === "agent_message_chunk" ||
      update?.sessionUpdate === "agent_thought_chunk"
    ) {
      say(
        update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking",
        update.content.text,
        update.messageId,
      );
    } else if (update?.sessionUpdate === "tool_call") {
      call(update);
    } else if (update?.sessionUpdate === "tool_call_update") {
      if (!calls.get(update.toolCallId)?.done && update.rawInput) call(update);
      else result(update);
    }
  }
}

out({
  type: "hello",
  contract: 1,
  stream: "recorded",
  runner: { id: "recorded", name: "Dana's laptop" },
  agents: [
    {
      id: "claude-code",
      name: "Claude Code",
      version: "2.1.358",
      state: "ready",
      can: ["steer", "images"],
    },
    {
      id: "codex",
      name: "Codex",
      version: "0.180.0",
      state: "ready",
      can: ["steer", "images"],
    },
  ],
});
translate("claude-code", "claude-code.jsonl");
translate("codex", "codex.jsonl");
fs.writeFileSync(here("login-links.jsonl"), `${lines.join("\n")}\n`);
console.log(`${lines.length} lines, ${seq} records`);
