import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { answer, serveMcp, type RecallEngine } from "../src/cli/mcp";
import { startRecallEngine } from "../src/cli/mcp-engine";
import { writePortFile } from "../src/portfile";

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "lore-mcp-")));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "claude"));
  vi.stubEnv("CODEX_HOME", join(home, "codex"));
  vi.stubEnv("MEH_HOME", join(home, "meh"));
  vi.stubEnv("ANTHROPIC_BASE_URL", "");
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
  vi.stubEnv("CLAUDE_PROJECT_DIR", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const recall = (args: object, meta?: object) => ({
  name: "lore_recall",
  arguments: args,
  ...(meta ? { _meta: meta } : {}),
});

describe("protocol", () => {
  const call = async () => "found it";
  const ask = (method: string, params?: object, hidden = false) =>
    answer({ jsonrpc: "2.0", id: 7, method, params }, call, hidden);

  test("agrees on a protocol version that both know", async () => {
    for (const [asked, given] of [
      ["2025-06-18", "2025-06-18"],
      ["2099-01-01", "2025-11-25"],
    ])
      expect(await ask("initialize", { protocolVersion: asked })).toMatchObject(
        {
          id: 7,
          result: {
            protocolVersion: given,
            instructions: expect.stringContaining("lore_recall"),
          },
        },
      );
  });

  test("offers one tool, which Claude Code lists up front", async () => {
    expect(await ask("tools/list")).toMatchObject({
      result: {
        tools: [
          {
            name: "lore_recall",
            _meta: { "anthropic/alwaysLoad": true },
            annotations: { readOnlyHint: true },
          },
        ],
      },
    });
    expect(await ask("tools/call", recall({ query: "x" }))).toMatchObject({
      result: { content: [{ type: "text", text: "found it" }] },
    });
  });

  test("describes its arguments in a way that every model API accepts", async () => {
    const reply = await ask("tools/list");
    const result = reply?.result as
      | { tools: { inputSchema: Record<string, unknown> }[] }
      | undefined;
    const inputSchema = result?.tools[0]?.inputSchema;
    expect(inputSchema).toMatchObject({
      type: "object",
      properties: { query: { type: "string" }, id: { type: "string" } },
    });
    for (const keyword of ["anyOf", "oneOf", "allOf", "enum", "not"])
      expect(inputSchema).not.toHaveProperty(keyword);
  });

  test("offers nothing to an agent that has the gateway's own recall", async () => {
    expect(await ask("tools/list", {}, true)).toMatchObject({
      result: { tools: [] },
    });
    const reply = await ask("initialize", {}, true);
    expect(reply?.result).not.toHaveProperty("instructions");
  });

  test("answers what it does not know, but not notifications", async () => {
    expect(await ask("server/discover")).toMatchObject({
      error: { code: -32601 },
    });
    expect(await ask("tools/call", { name: "rm" })).toMatchObject({
      error: { code: -32602 },
    });
    expect(
      await answer({ method: "notifications/initialized" }, call),
    ).toBeUndefined();
  });
});

describe("serving", () => {
  async function serve(
    load: () => Promise<RecallEngine>,
    lines: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const input = new PassThrough();
    const output = new PassThrough();
    input.end(lines.map((line) => `${line}\n`).join(""));
    await serveMcp(load, input, output);
    output.end();
    const text = (await output.toArray()).join("");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  const request = (id: number, method: string, params?: object) =>
    JSON.stringify({ jsonrpc: "2.0", id, method, params });

  test("introduces itself without loading the engine", async () => {
    const load = vi.fn<() => Promise<RecallEngine>>();
    const replies = await serve(load, [
      request(1, "initialize"),
      request(2, "tools/list"),
    ]);
    expect(replies.map((reply) => reply.id)).toEqual([1, 2]);
    expect(load).not.toHaveBeenCalled();
  });

  test("a search that fails is an answer, and the next one tries again", async () => {
    const stop = vi.fn(async () => {});
    const load = vi
      .fn<() => Promise<RecallEngine>>()
      .mockRejectedValueOnce(new Error("private words"))
      .mockResolvedValue({ call: async () => "ok", stop });
    const input = new PassThrough();
    const output = new PassThrough();
    const serving = serveMcp(load, input, output);
    input.write(`${request(1, "tools/call", recall({ query: "x" }))}\n`);
    await vi.waitFor(() => expect(output.readableLength).toBeGreaterThan(0));
    const first = String(output.read());
    expect(first).toContain('"id":1');
    expect(first).toContain("-32603");
    expect(first).not.toContain("private words");
    input.end(`{oops\n${request(2, "tools/call", recall({ query: "x" }))}\n`);
    await serving;
    const rest = String(output.read());
    expect(rest).toContain("-32700");
    expect(rest).toContain('"text":"ok"');
    expect(stop).toHaveBeenCalledOnce();
  });

  test("hides its tool behind the local gateway only", async () => {
    writePortFile(45_678);
    for (const [url, tools] of [
      ["http://127.0.0.1:45678", 0],
      ["http://127.0.0.1:45679", 1],
      ["https://api.anthropic.com", 1],
    ] as const) {
      vi.stubEnv("ANTHROPIC_BASE_URL", url);
      const [reply] = await serve(vi.fn(), [request(1, "tools/list")]);
      expect((reply.result as { tools: unknown[] }).tools).toHaveLength(tools);
    }
  });
});

describe("the engine", () => {
  function session(id: string, cwd: string, text: string): void {
    const dir = join(home, "claude", "projects", "p");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${id}.jsonl`),
      `${JSON.stringify({
        type: "user",
        sessionId: id,
        cwd,
        uuid: id,
        timestamp: "2026-12-24T10:00:00Z",
        message: { role: "user", content: text },
      })}\n`,
    );
  }

  async function search(params: object): Promise<string> {
    const engine = await startRecallEngine();
    try {
      return await engine.call(params as Record<string, unknown>);
    } finally {
      await engine.stop();
    }
  }

  test("finds other sessions, but not the question it was asked", async () => {
    const cwd = join(home, "widgets");
    mkdirSync(cwd);
    session("old", cwd, "the otter port is 4242");
    session("now", cwd, "what was the otter port?");
    vi.stubEnv("CLAUDE_PROJECT_DIR", cwd);
    // Codex names the session in the call, Claude Code in the environment.
    const byCall = await search(
      recall({ query: "otter port" }, { threadId: "now" }),
    );
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "now");
    const byEnvironment = await search(recall({ query: "otter port" }));
    for (const text of [byCall, byEnvironment]) {
      expect(text).toContain("4242");
      expect(text).not.toContain("what was");
    }
    const own = await search(recall({ query: "otter port", scope: "session" }));
    expect(own).toContain("what was");
    expect(own).not.toContain("4242");
  });

  test("knows a Meh conversation by its directory", async () => {
    const cwd = join(home, "meh", "worktrees", "widgets", "1");
    mkdirSync(cwd, { recursive: true });
    session("meh-now", cwd, "what was the badger port?");
    vi.stubEnv("CLAUDE_PROJECT_DIR", cwd);
    expect(await search(recall({ query: "badger port" }))).not.toContain(
      "what was",
    );
    expect(
      await search(recall({ query: "badger port", scope: "session" })),
    ).toContain("what was");
  });

  test("says so when the session is unknown", async () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", home);
    expect(await search(recall({ query: "x", scope: "session" }))).toContain(
      "use another scope",
    );
  });
});
