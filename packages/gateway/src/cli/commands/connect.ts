/** `lore connect`: recall in agents that run on their own, see `../connect.ts`. */
import type { ConnectResult } from "../connect";
import { buildOutputCommand } from "../lib/command";

type ConnectFlags = { remove: boolean };

function renderHuman(data: ConnectResult): string {
  const lines = data.agents.map(({ agent, ok, error }) =>
    ok
      ? `[lore] ${agent}: ${data.action}.`
      : `[lore] ${agent}: not ${data.action}. ${error}`,
  );
  if (lines.length === 0)
    lines.push(
      "[lore] Neither Claude Code nor Codex was found on this computer.",
    );
  if (data.sessions) {
    const { read, left } = data.sessions;
    lines.push(
      `[lore] Read ${read} session file(s).` +
        (left > 0
          ? ` The other ${left} are read in the background when an agent starts.`
          : ""),
    );
  }
  if (data.meh)
    lines.push(
      "",
      "Meh needs one step by hand: Settings > Connectors > Add your own, with this command:",
      "",
      `  ${data.meh}`,
    );
  return lines.join("\n");
}

export const connectCommand = buildOutputCommand<
  ConnectResult,
  ConnectFlags,
  []
>({
  brief: "Give Claude Code, Codex and Meh recall, without a gateway",
  fullDescription:
    "Installs a small plugin in Claude Code and Codex that searches your " +
    "earlier sessions. The agents keep running as before, on your own " +
    "accounts, and nothing goes through a proxy. Then reads the sessions that " +
    "are already on this computer. Undo with --remove, which keeps what Lore " +
    "has learned.",
  parameters: {
    flags: {
      remove: {
        kind: "boolean",
        brief: "Take the plugin out again",
        default: false,
      },
    },
  },
  config: { renderHuman },
  async handler(flags) {
    const { connect, disconnect } = await import("../connect");
    const { close } = await import("@loreai/core");
    let data: ConnectResult;
    if (flags.remove) {
      data = await disconnect();
    } else {
      const stderr = process.stderr;
      data = await connect((done, total) => {
        if (stderr.isTTY)
          stderr.write(`\r[lore] Reading sessions: ${done} of ${total}`);
        if (stderr.isTTY && done === total) stderr.write("\r\x1b[K");
      });
      close();
    }
    if (data.agents.some((agent) => !agent.ok)) process.exitCode = 1;
    return {
      kind: "value" as const,
      data,
      hint:
        !flags.remove && data.agents.some((agent) => agent.ok)
          ? "Start a new session and ask about something from an earlier one."
          : undefined,
    };
  },
});
