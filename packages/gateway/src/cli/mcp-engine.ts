/** The part of `lore mcp` that searches, see `mcp.ts` for the part that talks. */
import { join, sep } from "node:path";
import {
  acquireSessionImportLease,
  close,
  config,
  createRecallToolExecutor,
  findSessionFiles,
  importSessionFiles,
  load,
  log,
  mehHome,
  releaseSessionImportLease,
  sessionProjectPath,
  sessionsInDirectory,
  storedSessionID,
} from "@loreai/core";
import { record, type Json, type RecallEngine } from "./mcp";

/** How long a recall may wait for new session lines to be read. */
const PATIENCE_MS = 3_000;
/** Shorter than the lease, so that it is renewed in time. */
const BACKGROUND_SLICE_MS = 20_000;

/** Where the conversation runs. Meh and Codex start us in its directory. */
function conversationDirectory(): string {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

export async function startRecallEngine(): Promise<RecallEngine> {
  log.silenceStderr();
  const cwd = conversationDirectory();
  const projectPath = sessionProjectPath(cwd);
  await load(projectPath);
  // Each agent has a process of its own, which cannot all hold a local model.
  // The gateway embeds what is stored here, for the searches that go through it.
  const { embeddings } = config().search;
  if (embeddings.provider === "local") embeddings.enabled = false;

  const recall = createRecallToolExecutor();
  const stop = new AbortController();
  const history = readHistory(stop.signal);
  return {
    async call(params) {
      // Memory that is slightly behind is better than no answer.
      const { left } = await catchUp(Date.now() + PATIENCE_MS);
      const { current, sessionID } = sessions(params, cwd);
      const args = record(params.arguments);
      if (args.scope === "session" && !sessionID)
        return "This agent does not say which session it is in, so use another scope.";
      const text = await recall(args, {
        projectPath,
        sessionID,
        excludeSessionIDs: current,
      });
      if (left === 0 || args.id || args.ids) return text;
      const files =
        left === 1 ? "1 session file is" : `${left} session files are`;
      return `${text}\n\n${files} still being read, so there may be more soon.`;
    },
    async stop() {
      stop.abort();
      await history;
      close();
    },
  };
}

/** What the model has in context, so that it does not find its own question. */
function sessions(
  params: Json,
  cwd: string,
): { current: string[]; sessionID?: string } {
  // Codex says with each call which thread it comes from.
  const thread = record(params._meta).threadId;
  const native =
    typeof thread === "string" ? thread : process.env.CLAUDE_CODE_SESSION_ID;
  if (native) {
    const sessionID = storedSessionID(native);
    return { current: [sessionID], sessionID };
  }
  // Meh does not say it, but gives each conversation a directory of its own.
  if (!cwd.startsWith(join(mehHome(), "worktrees") + sep))
    return { current: [] };
  const current = sessionsInDirectory(cwd);
  return {
    current,
    sessionID: current.length === 1 ? current[0] : undefined,
  };
}

async function catchUp(deadline: number): Promise<{ left: number }> {
  try {
    return await importSessionFiles(findSessionFiles(), { deadline });
  } catch {
    log.warn("mcp: could not read session files");
    return { left: 0 };
  }
}

/** The first read can take minutes. One process does it for all of them. */
async function readHistory(signal: AbortSignal): Promise<void> {
  const owner = `${process.pid}-${Date.now()}`;
  try {
    while (!signal.aborted && acquireSessionImportLease(owner)) {
      const { left } = await importSessionFiles(findSessionFiles(), {
        deadline: Date.now() + BACKGROUND_SLICE_MS,
        signal,
      });
      if (left === 0) break;
    }
    releaseSessionImportLease(owner);
  } catch {
    log.warn("mcp: reading old sessions stopped");
  }
}
