/**
 * A runner that runs nothing. It plays a recorded thread and keeps the same
 * contract as the real one, so the app's screens can be built before the real
 * runner exists. It also works inside a browser test, without a server.
 *
 * It answers the person's actions, within the limits of a recording: stop, a
 * message in the middle of a turn, closing, reconnecting and repeated commands
 * behave as agreed. What the agent says comes from the recording, whatever
 * the person writes.
 */
import type {
  Agent,
  AgentId,
  AgentRequest,
  AppCommand,
  EndReason,
  Part,
  Problem,
  ProblemCode,
  Reply,
  RunnerEvent,
  Sender,
  SessionRecord,
  Source,
  Thread,
} from "./messages";

export interface RecordedLine {
  /** Milliseconds since the recording started. */
  at: number;
  in?: AppCommand;
  out?: RunnerEvent;
}

export function parseRecording(text: string): RecordedLine[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedLine);
}

export interface StandInOptions {
  recording: RecordedLine[];
  /** Multiplies every pause: 1 is as recorded, 3 is slower, 0 is at once. */
  pace?: number;
  /** Also start with some threads in the list, so it isn't empty. */
  examples?: boolean;
  /** The account behind every command. The real runner gets it from sign-in. */
  account?: string;
}

/** The recorded turn: what the agent did after one message. */
interface Turn {
  agent: AgentId;
  lines: RecordedLine[];
}

interface State {
  thread: Thread;
  /** Where this thread's agents keep their sessions. */
  sessions: Map<AgentId, string>;
  records: SessionRecord[];
  drafts: Map<string, { sender: Sender; parts: Part[] }>;
  requests: Map<string, AgentRequest>;
  /** Recorded turns that this thread has not used yet. */
  turns: Turn[];
  playing: { lines: RecordedLine[]; next: number; at: number } | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Connection {
  send: (event: RunnerEvent) => void;
  open: Set<string>;
}

/** Records that `open` sends at most. Older ones are in the store. */
const OPEN_LIMIT = 200;
const REPLY_LIMIT = 1_000;

const NEEDED: Record<AppCommand["type"], Record<string, string>> = {
  open: { thread: "string" },
  leave: { thread: "string" },
  start: {
    thread: "string",
    project: "string",
    folder: "string",
    agent: "string",
    record: "string",
    parts: "array",
  },
  send: { thread: "string", record: "string", parts: "array" },
  stop: { thread: "string" },
  answer: { thread: "string", request: "string" },
  close: { thread: "string" },
};

class Refusal extends Error {
  constructor(
    readonly code: ProblemCode,
    text: string,
  ) {
    super(text);
  }
}

function turnsOf(recording: RecordedLine[]): Turn[] {
  const turns: Turn[] = [];
  let agent: AgentId = "claude-code";
  let idle = true;
  for (const line of recording) {
    const command = line.in;
    if (command?.type === "start" || (command?.type === "send" && idle)) {
      agent = command.agent ?? agent;
      turns.push({ agent, lines: [] });
      idle = false;
      continue;
    }
    turns.at(-1)?.lines.push(line);
    if (line.out?.type === "thread") idle = line.out.thread.state === "idle";
  }
  return turns;
}

export class StandInRunner {
  private readonly threads = new Map<string, State>();
  private readonly connections = new Map<string, Connection>();
  private readonly replies = new Map<string, Reply>();
  private readonly agents: Agent[];
  private readonly turns: Turn[];
  private readonly pace: number;
  private readonly account: string;
  private ids = 0;
  /** While setting up the examples, turns play at once. */
  private instant = false;

  constructor(options: StandInOptions) {
    const hello = options.recording.find((line) => line.out?.type === "hello");
    this.agents = hello?.out?.type === "hello" ? hello.out.agents : [];
    this.turns = turnsOf(options.recording);
    this.pace = options.pace ?? 1;
    this.account = options.account ?? "you";
    if (options.examples) this.addExamples();
  }

  /** Opens one connection. `send` gets every event, starting with `hello`. */
  connect(send: (event: RunnerEvent) => void): {
    stream: string;
    close: () => void;
  } {
    const stream = this.id("stream");
    this.connections.set(stream, { send, open: new Set() });
    send({
      type: "hello",
      contract: 1,
      stream,
      runner: { id: "stand-in", name: "Stand-in runner" },
      agents: this.agents,
    });
    for (const { thread } of this.threads.values())
      send({ type: "thread", thread: { ...thread } });
    return { stream, close: () => void this.connections.delete(stream) };
  }

  /** Handles one command that came with the connection named `stream`. */
  handle(stream: string, command: AppCommand): Reply {
    const before = this.replies.get(command.id);
    // `open` and `leave` are about one connection, so they always run.
    if (before && command.type !== "open" && command.type !== "leave")
      return before;
    let reply: Reply;
    try {
      this.run(stream, command);
      reply = { id: command.id, ok: true };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const problem: Problem = { code: error.code, text: error.message };
      reply = { id: command.id, ok: false, problem };
    }
    this.replies.set(command.id, reply);
    const oldest = this.replies.keys().next();
    if (this.replies.size > REPLY_LIMIT && !oldest.done)
      this.replies.delete(oldest.value);
    return reply;
  }

  /** Stops every timer. */
  dispose(): void {
    for (const state of this.threads.values())
      if (state.timer) clearTimeout(state.timer);
    this.connections.clear();
  }

  // ------------------------------------------------------------- commands

  private run(stream: string, command: AppCommand): void {
    const needed = NEEDED[command.type];
    if (!needed)
      throw new Refusal("bad_request", "The runner doesn't know this.");
    for (const [field, type] of Object.entries(needed)) {
      const value = (command as Record<string, unknown>)[field];
      if (type === "array" ? !Array.isArray(value) : typeof value !== type)
        throw new Refusal("bad_request", `${command.type} needs ${field}.`);
    }
    if (command.type === "start") return this.start(command);
    const state = this.threads.get(command.thread);
    if (!state)
      throw new Refusal("unknown_thread", "This runner has no such thread.");

    switch (command.type) {
      case "open":
        return this.open(stream, state, command.after);
      case "leave":
        this.connections.get(stream)?.open.delete(state.thread.id);
        return;
      case "send": {
        if (state.thread.state === "closed")
          throw new Refusal("closed", "This thread is closed.");
        // The same message again, for example from a retry with a new command.
        if (state.records.some((record) => record.id === command.record))
          return;
        const switching = command.agent && command.agent !== state.thread.agent;
        if (state.playing) {
          if (switching)
            throw new Refusal(
              "busy",
              "Wait for the turn to end, or stop it, before changing the agent.",
            );
          this.save(state, command.record, this.person, command.parts);
          return;
        }
        if (command.agent) this.useAgent(state, command.agent);
        this.beginTurn(state, command.record, command.parts);
        return;
      }
      case "stop":
        if (state.playing) this.stop(state, this.person, "stopped");
        return;
      case "answer":
        return this.answer(state, command);
      case "close":
        if (state.playing) this.stop(state, this.person, "stopped");
        this.update(state, { state: "closed", error: undefined });
        return;
    }
  }

  private start(command: AppCommand & { type: "start" }): void {
    if (this.threads.has(command.thread)) return;
    this.checkAgent(command.agent);
    if (command.from) {
      const parent = this.threads.get(command.from.thread);
      if (parent?.thread.from)
        throw new Refusal(
          "unsupported",
          "A side thread can't start from another side thread.",
        );
    }
    const first = command.parts.find((part) => part.type === "text");
    const title = first?.type === "text" ? first.text.slice(0, 80) : "";
    const state: State = {
      thread: {
        id: command.thread,
        title: title || "New thread",
        project: command.project,
        folder: command.folder,
        agent: command.agent,
        state: "starting",
        active: Date.now(),
        ...(command.from ? { from: command.from } : {}),
      },
      sessions: new Map(),
      records: [],
      drafts: new Map(),
      requests: new Map(),
      // The recording is a main thread. A side thread gets a made-up answer.
      turns: command.from ? [] : [...this.turns],
      playing: null,
      timer: null,
    };
    this.threads.set(command.thread, state);
    this.update(state, {});
    this.useAgent(state, command.agent);
    this.beginTurn(state, command.record, command.parts);
  }

  private open(stream: string, state: State, after: number | undefined): void {
    const connection = this.connections.get(stream);
    if (!connection)
      throw new Refusal("bad_request", "This connection is gone. Reconnect.");
    const { send } = connection;
    const thread = state.thread.id;
    // Only now, so that nothing live arrives in front of what came before it.
    connection.open.add(thread);
    const total = state.records.length;
    const from = Math.max(after ?? 0, total - OPEN_LIMIT, 0);
    for (let index = from; index < total; index++) {
      const record = state.records[index];
      if (record) send({ type: "record", seq: index + 1, record });
    }
    for (const [record, { sender, parts }] of state.drafts)
      for (const [part, set] of parts.entries())
        send({ type: "draft", thread, record, sender, part, set });
    for (const request of state.requests.values())
      send({ type: "request", thread, request });
    send({
      type: "caught_up",
      thread,
      ...(total ? { first: Math.min(from + 1, total) } : {}),
    });
    send({ type: "thread", thread: { ...state.thread } });
  }

  private answer(state: State, command: AppCommand & { type: "answer" }): void {
    const request = state.requests.get(command.request);
    if (!request)
      throw new Refusal(
        "already_answered",
        "This was already answered, or the agent no longer needs it.",
      );
    let text: string;
    let rejected = false;
    if (request.kind === "permission") {
      const choice = request.choices.find((one) => one.id === command.choice);
      if (!choice)
        throw new Refusal("bad_request", "That is not one of the choices.");
      text = choice.label;
      rejected = choice.effect.startsWith("reject");
    } else {
      const answers = request.questions.map((question) => {
        const given = command.answers?.[question.id];
        const picked = (given?.choices ?? []).map(
          (id) => question.choices.find((choice) => choice.id === id)?.label,
        );
        if (
          picked.includes(undefined) ||
          (picked.length > 1 && !question.many) ||
          (given?.text && !question.write) ||
          (!picked.length && !given?.text)
        )
          throw new Refusal("bad_request", "That doesn't answer the question.");
        return [...picked, given?.text].filter(Boolean).join(", ");
      });
      text = answers.join("\n");
    }
    const call = request.call ?? request.id;
    this.save(state, this.id("record"), this.person, [
      { type: "answer", call, text },
    ]);
    this.closeRequest(state, request.id, "answered");
    if (state.requests.size) return;
    this.update(state, { state: "running" });
    if (!rejected) {
      this.play(state);
      return;
    }
    // The recording only knows what happened after a yes.
    this.save(state, this.id("record"), this.agent(state), [
      { type: "output", call, text: "The person said no.", error: true },
    ]);
    this.playText(
      state,
      "I won't do that. This is the stand-in runner, and its recording only continues after a yes, so the turn ends here.",
    );
  }

  // ---------------------------------------------------------------- turns

  private beginTurn(state: State, record: string, parts: Part[]): void {
    this.save(state, record, this.person, parts);
    this.update(state, { state: "running", error: undefined });
    const index = state.turns.findIndex(
      (turn) => turn.agent === state.thread.agent,
    );
    const turn = state.turns[index];
    if (turn) {
      // Turns before this one belong to the other agent and would be out of
      // order later.
      state.turns = state.turns.slice(index + 1);
      const first = turn.lines[0]?.at ?? 0;
      state.playing = { lines: turn.lines, next: 0, at: first };
      this.play(state);
      return;
    }
    const quote = state.thread.from?.quote;
    this.playText(
      state,
      quote
        ? `You asked about “${quote}”. This is the stand-in runner, so there is no real answer.`
        : "This is the stand-in runner. Its recording has no more turns for this agent, so there is no real answer.",
    );
  }

  /** Plays text that isn't in the recording, word by word. */
  private playText(state: State, text: string): void {
    const record = this.id("record");
    const sender = this.agent(state);
    const thread = state.thread.id;
    const base = { type: "draft", thread, record, sender, part: 0 } as const;
    const words = text.match(/\S+\s*/g) ?? [];
    const lines = words.map(
      (word, index): RecordedLine => ({
        at: index * 40,
        out: index
          ? { ...base, append: word }
          : { ...base, set: { type: "text", text: word } },
      }),
    );
    state.playing = { lines, next: 0, at: 0 };
    this.play(state);
  }

  /** Plays until the turn ends or needs an answer. */
  private play(state: State): void {
    const { playing } = state;
    if (!playing) return;
    while (playing.next < playing.lines.length) {
      const line = playing.lines[playing.next];
      if (!line) break;
      const wait = this.instant ? 0 : (line.at - playing.at) * this.pace;
      if (wait > 0) {
        playing.at = line.at;
        state.timer = setTimeout(() => {
          state.timer = null;
          this.play(state);
        }, wait);
        return;
      }
      playing.at = line.at;
      playing.next++;
      this.replay(state, line);
      if (state.requests.size) {
        // The time that Dana took to answer is not ours to replay.
        const reply = playing.lines.findIndex(
          (later, index) =>
            index >= playing.next && later.in?.type === "answer",
        );
        if (reply >= 0) {
          playing.next = reply + 1;
          playing.at = playing.lines[reply]?.at ?? playing.at;
        }
        this.update(state, { state: "waiting" });
        return;
      }
    }
    this.finishDrafts(state);
    state.playing = null;
    this.update(state, { state: "idle" });
  }

  /**
   * Only what the agent did comes from the recording. What the person did, and
   * what follows from it, depends on the person at the screen.
   */
  private replay(state: State, line: RecordedLine): void {
    const event = line.out;
    if (!event) return;
    const thread = state.thread.id;
    const own = (id: string) => `${thread}.${id}`;
    if (event.type === "draft") {
      const record = own(event.record);
      const sender = { ...event.sender, account: this.account };
      this.draft(state, { ...event, thread, record, sender });
    } else if (event.type === "request") {
      const request = { ...event.request, id: own(event.request.id) };
      state.requests.set(request.id, request);
      this.toOpen(state, { type: "request", thread, request });
    } else if (event.type === "notice") {
      this.toOpen(state, { ...event, thread });
    } else if (
      event.type === "record" &&
      event.record.sender.type === "agent"
    ) {
      const { record } = event;
      const sender = { ...record.sender, account: this.account };
      this.save(state, own(record.id), sender, record.parts, record.source);
    }
  }

  private stop(state: State, sender: Sender, reason: EndReason): void {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.playing = null;
    for (const id of state.requests.keys())
      this.closeRequest(state, id, "withdrawn");
    this.finishDrafts(state);
    this.save(state, this.id("record"), sender, [{ type: "end", reason }]);
    this.update(state, { state: "idle" });
  }

  /** What the person already read must not disappear. */
  private finishDrafts(state: State): void {
    for (const [id, { sender, parts }] of state.drafts)
      this.save(state, id, sender, parts);
  }

  // --------------------------------------------------------------- events

  private draft(state: State, event: RunnerEvent & { type: "draft" }): void {
    const draft = state.drafts.get(event.record) ?? {
      sender: event.sender,
      parts: [],
    };
    state.drafts.set(event.record, draft);
    if ("set" in event) {
      draft.parts[event.part] = event.set;
    } else {
      const part = draft.parts[event.part];
      if (part && "text" in part)
        draft.parts[event.part] = {
          ...part,
          text: (part.text ?? "") + event.append,
        };
    }
    this.toOpen(state, event);
  }

  private save(
    state: State,
    id: string,
    sender: Sender,
    parts: Part[],
    source?: Source,
  ): void {
    const { agent, project } = state.thread;
    const after = state.records.at(-1)?.id;
    const session = state.sessions.get(agent);
    const record: SessionRecord = {
      v: 1,
      id,
      thread: state.thread.id,
      project,
      at: Date.now(),
      ...(after ? { after } : {}),
      sender,
      source:
        sender.type === "agent"
          ? { ...source, harness: agent, ...(session ? { session } : {}) }
          : { harness: "lore" },
      parts,
    };
    state.drafts.delete(id);
    state.records.push(record);
    this.toOpen(state, { type: "record", seq: state.records.length, record });
  }

  private closeRequest(
    state: State,
    request: string,
    outcome: "answered" | "withdrawn",
  ): void {
    state.requests.delete(request);
    const thread = state.thread.id;
    this.toOpen(state, { type: "request_closed", thread, request, outcome });
  }

  private update(state: State, change: Partial<Thread>): void {
    state.thread = { ...state.thread, ...change, active: Date.now() };
    if (state.thread.error === undefined) delete state.thread.error;
    for (const { send } of this.connections.values())
      send({ type: "thread", thread: { ...state.thread } });
  }

  /** To everyone who has this thread open. */
  private toOpen(state: State, event: RunnerEvent): void {
    for (const { send, open } of this.connections.values())
      if (open.has(state.thread.id)) send(event);
  }

  // -------------------------------------------------------------- helpers

  private get person(): Sender {
    return { type: "person", account: this.account };
  }

  private agent(state: State): Sender {
    const name = state.thread.agent;
    return { type: "agent", account: this.account, name };
  }

  private checkAgent(id: AgentId): void {
    const agent = this.agents.find((one) => one.id === id);
    if (!agent || agent.state === "missing")
      throw new Refusal("agent_missing", "That agent isn't installed.");
    if (agent.state === "signed_out")
      throw new Refusal("signed_out", `Sign in to ${agent.name} first.`);
  }

  private useAgent(state: State, agent: AgentId): void {
    this.checkAgent(agent);
    const session = state.sessions.get(agent) ?? this.id(agent);
    state.sessions.set(agent, session);
    state.thread = { ...state.thread, agent, session };
  }

  private id(kind: string): string {
    return `${kind}-${(++this.ids).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /** One thread that is done, one that waits for an answer, one that failed. */
  private addExamples(): void {
    this.instant = true;
    const begin = (thread: string, text: string) => {
      this.start({
        id: this.id("command"),
        type: "start",
        thread,
        project: "login-demo",
        folder: "/home/dana/login-demo",
        agent: "claude-code",
        record: `${thread}.first`,
        parts: [{ type: "text", text }],
      });
      const state = this.threads.get(thread);
      if (!state) throw new Error(`example ${thread} did not start`);
      return state;
    };
    const yes = (state: State) => {
      for (const request of state.requests.values())
        this.answer(state, {
          id: this.id("command"),
          type: "answer",
          thread: state.thread.id,
          request: request.id,
          ...(request.kind === "permission"
            ? { choice: request.choices[0]?.id }
            : {
                answers: Object.fromEntries(
                  request.questions.map((question) => [
                    question.id,
                    { choices: [question.choices[0]?.id ?? ""] },
                  ]),
                ),
              }),
        });
    };
    const done = begin("example-done", "Make login links expire");
    while (done.requests.size) yes(done);
    begin("example-waiting", "Expire login links after 15 minutes");
    const failed = begin("example-failed", "Clean up the login code");
    this.stop(failed, { type: "service", name: "lore" }, "failed");
    this.update(failed, {
      state: "failed",
      error: { code: "signed_out", text: "Sign in to Claude Code first." },
    });
    this.instant = false;
  }
}
