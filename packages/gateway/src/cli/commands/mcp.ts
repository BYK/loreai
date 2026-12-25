/**
 * `lore mcp`: the MCP server that agents start, see `../mcp.ts`. The packaged
 * programs start that file directly, so this runs in development only.
 */
import { buildCommand } from "../lib/command";

export const mcpCommand = buildCommand({
  brief: "Serve recall to an agent over MCP (stdio)",
  fullDescription:
    "Started by an agent, not by you: `lore connect` sets that up for Claude " +
    "Code and Codex. For another MCP client, enter `lore mcp` as the command. " +
    "Reads the session files of Claude Code, Codex and Meh on this computer. " +
    "Needs no gateway and calls no model.",
  async handler() {
    const { serveMcp } = await import("../mcp");
    const { safeExit } = await import("../exit");
    await serveMcp(async () =>
      (await import("../mcp-engine")).startRecallEngine(),
    );
    // Search workers and telemetry would keep the process around.
    safeExit(0);
  },
});
