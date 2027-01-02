/**
 * Turns runner events into what a screen shows, and reports every event that
 * breaks the contract. The app can build on it, and the tests of both the
 * stand-in and the real runner can feed it everything they send.
 */
import type {
  Agent,
  AgentRequest,
  Part,
  RunnerEvent,
  Sender,
  SessionRecord,
  Thread,
} from "./messages";

export interface Draft {
  id: string;
  sender: Sender;
  parts: Part[];
}

export interface ThreadView {
  thread: Thread | null;
  records: SessionRecord[];
  /** Number of the last record, or null before the first one. */
  seq: number | null;
  drafts: Map<string, Draft>;
  requests: Map<string, AgentRequest>;
  caughtUp: boolean;
}

export interface View {
  stream: string | null;
  agents: Agent[];
  threads: Map<string, ThreadView>;
  notices: { thread?: string; level: string; text: string }[];
}

export function createView(): View {
  return { stream: null, agents: [], threads: new Map(), notices: [] };
}

/**
 * Call when the connection is lost. Finished records stay. Everything live is
 * forgotten, because the runner sends it again after `open`.
 */
export function disconnect(view: View): void {
  view.stream = null;
  for (const entry of view.threads.values()) {
    entry.drafts.clear();
    entry.requests.clear();
    entry.caughtUp = false;
  }
}

function threadView(view: View, id: string): ThreadView {
  let entry = view.threads.get(id);
  if (!entry) {
    entry = {
      thread: null,
      records: [],
      seq: null,
      drafts: new Map(),
      requests: new Map(),
      caughtUp: false,
    };
    view.threads.set(id, entry);
  }
  return entry;
}

function knowsCall(entry: ThreadView, call: string): boolean {
  const has = (parts: Part[]) =>
    parts.some((part) => part.type === "call" && part.call === call);
  return (
    entry.records.some((record) => has(record.parts)) ||
    [...entry.drafts.values()].some((draft) => has(draft.parts))
  );
}

/** Applies one event. Returns what was wrong with it, normally nothing. */
export function apply(view: View, event: RunnerEvent): string[] {
  const wrong: string[] = [];
  if (event.type !== "hello" && view.stream === null)
    wrong.push(`${event.type} came before hello`);

  switch (event.type) {
    case "hello":
      view.stream = event.stream;
      view.agents = event.agents;
      break;
    case "thread": {
      const entry = threadView(view, event.thread.id);
      entry.thread = event.thread;
      if (!entry.caughtUp) break;
      const { state } = event.thread;
      const turn = ["starting", "running", "waiting"].includes(state);
      if (!turn && entry.drafts.size)
        wrong.push(`thread is ${state} but a message is unfinished`);
      if ((state === "waiting") !== entry.requests.size > 0)
        wrong.push(
          `thread is ${state} with ${entry.requests.size} open requests`,
        );
      if ((state === "failed") !== (event.thread.error !== undefined))
        wrong.push("error is there exactly when a thread has failed");
      break;
    }
    case "record": {
      const { record, seq } = event;
      const entry = threadView(view, record.thread);
      if (entry.seq !== null && seq !== entry.seq + 1)
        wrong.push(`record ${seq} came after record ${entry.seq}`);
      if (entry.records.some((old) => old.id === record.id))
        wrong.push(`record ${record.id} came twice`);
      for (const part of record.parts)
        if (
          (part.type === "output" || part.type === "answer") &&
          // Records older than the first one sent may hold the call.
          entry.records.length > 0 &&
          !knowsCall(entry, part.call)
        )
          wrong.push(`${part.type} for unknown call ${part.call}`);
      entry.seq = seq;
      entry.records.push(record);
      entry.drafts.delete(record.id);
      break;
    }
    case "draft": {
      const entry = threadView(view, event.thread);
      if (entry.records.some((record) => record.id === event.record))
        wrong.push(`draft for finished record ${event.record}`);
      const draft = entry.drafts.get(event.record) ?? {
        id: event.record,
        sender: event.sender,
        parts: [],
      };
      entry.drafts.set(event.record, draft);
      if (event.part > draft.parts.length) {
        wrong.push(`draft skips to part ${event.part}`);
      } else if ("set" in event) {
        draft.parts[event.part] = event.set;
      } else {
        const part = draft.parts[event.part];
        if (part && "text" in part)
          draft.parts[event.part] = {
            ...part,
            text: (part.text ?? "") + event.append,
          };
        else
          wrong.push(`draft adds text to part ${event.part}, which has none`);
      }
      break;
    }
    case "request": {
      const entry = threadView(view, event.thread);
      const { request } = event;
      if (request.call !== undefined && !knowsCall(entry, request.call))
        wrong.push(`request for unknown call ${request.call}`);
      entry.requests.set(request.id, request);
      break;
    }
    case "request_closed":
      if (!threadView(view, event.thread).requests.delete(event.request))
        wrong.push(`request ${event.request} was not open`);
      break;
    case "notice":
      view.notices.push(event);
      break;
    case "caught_up":
      threadView(view, event.thread).caughtUp = true;
      break;
    case "ping":
      break;
  }
  return wrong;
}
