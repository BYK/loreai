/**
 * What the app and the runner say to each other.
 *
 * The runner starts Claude Code and Codex on someone's computer. The app shows
 * threads and sends what people do. This file is the whole agreement between
 * them: `RunnerEvent` goes to the app, `AppCommand` goes to the runner.
 *
 * Both sides ignore fields and message types they don't know, so adding one is
 * safe. Changing or removing one takes both owners.
 */

// ---------------------------------------------------------------- the record
// Copied from contracts/session-record.md, which owns it. Finished messages
// travel in exactly the shape in which they are stored.

export interface Sender {
  type: "person" | "agent" | "service";
  /** For an agent, the person it acts for. */
  account?: string;
  model?: string;
  name?: string;
}

export interface Source {
  harness: string;
  /** The harness's own ids, for finding the same message in its session file. */
  session?: string;
  entry?: string;
}

export type Part =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | {
      type: "call";
      call: string;
      tool: string;
      input: string;
      title?: string;
      /** Files this call changes. Both sides may be just the changed passage. */
      changes?: Change[];
    }
  | { type: "output"; call: string; text: string; error?: boolean }
  | { type: "answer"; call: string; text: string }
  | { type: "summary"; text: string }
  | {
      type: "file";
      media: string;
      name?: string;
      bytes: number;
      sha256: string;
      records?: string[];
    }
  /** Only for a turn that did not end normally. */
  | { type: "end"; reason: EndReason; text?: string };

export interface Change {
  path: string;
  /** Left out for a new file. */
  before?: string;
  /** Left out for a deleted file. */
  after?: string;
}

export type EndReason = "stopped" | "failed" | "limit" | "refused";

export interface SessionRecord {
  v: 1;
  id: string;
  thread: string;
  project: string;
  at?: number;
  after?: string;
  sender: Sender;
  source: Source;
  parts: Part[];
}

// ---------------------------------------------------------- runner to the app

export type AgentId = "claude-code" | "codex";

export interface Agent {
  id: AgentId;
  name: string;
  version?: string;
  state: "ready" | "signed_out" | "missing" | "outdated";
  /** What the app may offer. Read from the agent, never assumed from its name. */
  can: ("steer" | "images")[];
}

/**
 * - starting: the agent is being started
 * - running: a turn is in progress
 * - waiting: a turn is in progress and needs an answer from a person
 * - idle: ready for a message
 * - failed: the last turn or start failed, see `error`; a message tries again
 * - closed: ended for good, no more messages
 */
export type ThreadState =
  | "starting"
  | "running"
  | "waiting"
  | "idle"
  | "failed"
  | "closed";

export interface Passage {
  thread: string;
  record: string;
  quote: string;
}

export interface Thread {
  id: string;
  title: string;
  project: string;
  /** The folder the agent works in. */
  folder: string;
  /** The agent that answers the next message. */
  agent: AgentId;
  /** The agent's own session id, once it has one. */
  session?: string;
  state: ThreadState;
  /** Epoch ms of the last thing that happened. */
  active: number;
  /** Set on a side thread: where it was started from. */
  from?: Passage;
  error?: Problem;
}

export interface Choice {
  id: string;
  label: string;
  detail?: string;
}

export interface PermissionRequest {
  id: string;
  kind: "permission";
  /** The call that waits for the answer. */
  call: string;
  title: string;
  /** In the agent's own words and order. `effect` is for colour and shortcuts. */
  choices: (Choice & {
    effect: "allow" | "allow_always" | "reject" | "reject_always";
  })[];
}

export interface QuestionRequest {
  id: string;
  kind: "question";
  call?: string;
  questions: {
    id: string;
    text: string;
    choices: Choice[];
    /** More than one choice may be picked. */
    many: boolean;
    /** The person may write an answer instead of, or next to, a choice. */
    write: boolean;
  }[];
}

export type AgentRequest = PermissionRequest | QuestionRequest;

export type RunnerEvent =
  /** First on every connection, and again when an agent's state changes. */
  | {
      type: "hello";
      contract: 1;
      stream: string;
      runner: { id: string; name: string };
      agents: Agent[];
    }
  /** The thread as it is now. Sent for every thread after `hello`. */
  | { type: "thread"; thread: Thread }
  /** A finished message, already saved. `seq` counts up by one per thread. */
  | { type: "record"; seq: number; record: SessionRecord }
  /**
   * An unfinished message. Either part number `part` is now `set`, or `append`
   * goes onto that part's text. The finished record has the same id and
   * replaces it.
   */
  | ({
      type: "draft";
      thread: string;
      record: string;
      sender: Sender;
      part: number;
    } & ({ set: Part } | { append: string }))
  | { type: "request"; thread: string; request: AgentRequest }
  | {
      type: "request_closed";
      thread: string;
      request: string;
      /** withdrawn: the agent no longer needs it, for example after a stop. */
      outcome: "answered" | "withdrawn";
    }
  /** A message from the agent's program or the runner, not from the model. */
  | {
      type: "notice";
      thread?: string;
      level: "info" | "warning" | "error";
      text: string;
    }
  /**
   * Everything that `open` asked for has been sent. `first` is the number of
   * the oldest record the runner sent or would have sent; older ones are in
   * the store. Left out when the thread has no records.
   */
  | { type: "caught_up"; thread: string; first?: number }
  /** Every 15 seconds. After 40 silent seconds the runner counts as gone. */
  | { type: "ping" };

// ---------------------------------------------------------- app to the runner

/**
 * `id` is made up by the app. Sending the same command again with the same id
 * is always safe: it runs once and gets the same reply.
 */
export type AppCommand = { id: string } & (
  | {
      type: "open";
      thread: string;
      /** The last `seq` the app has, if any. */
      after?: number;
    }
  | { type: "leave"; thread: string }
  | {
      type: "start";
      /** Lore's id for the new thread, made up by the app. */
      thread: string;
      project: string;
      folder: string;
      agent: AgentId;
      /** The id that the person's first message keeps. */
      record: string;
      parts: Part[];
      from?: Passage;
    }
  | {
      type: "send";
      thread: string;
      record: string;
      parts: Part[];
      /** Continue in this agent from now on. Only while no turn is running. */
      agent?: AgentId;
    }
  | { type: "stop"; thread: string }
  | {
      type: "answer";
      thread: string;
      request: string;
      /** For a permission: one choice. */
      choice?: string;
      /** For a question: per question, the picked choices and written text. */
      answers?: { [question: string]: { choices: string[]; text?: string } };
    }
  | { type: "close"; thread: string }
);

export type ProblemCode =
  /** The message does not have the agreed shape. */
  | "bad_request"
  | "unknown_thread"
  /** The thread was closed for good. */
  | "closed"
  /** A turn is running, and this only works between turns. */
  | "busy"
  /** The session is open in a terminal or another program. */
  | "in_use"
  /** Someone else answered first, or the agent withdrew the request. */
  | "already_answered"
  | "agent_missing"
  | "signed_out"
  /** This person may not do this. */
  | "not_allowed"
  /** For example a side thread started from a side thread. */
  | "unsupported"
  /** The agent's program broke. */
  | "crashed";

export interface Problem {
  code: ProblemCode;
  /** One sentence for the person. */
  text: string;
}

/** `ok` means the runner has it. What comes of it arrives as events. */
export type Reply =
  | { id: string; ok: true }
  | { id: string; ok: false; problem: Problem };
