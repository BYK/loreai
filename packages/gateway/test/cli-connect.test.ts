import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  connect,
  disconnect,
  editPermission,
  isConnected,
  loreCommand,
} from "../src/cli/connect";

const RULE = "mcp__plugin_lore_lore";
let home: string;

function agent(name: string, script: string): void {
  const path = join(home, "bin", name);
  writeFileSync(
    path,
    `#!/bin/sh\necho "${name} $*" >> "${home}/log"\n${script}\n`,
  );
  chmodSync(path, 0o755);
}

const log = () => readFileSync(join(home, "log"), "utf8").trim().split("\n");
const settings = () => join(home, "claude", "settings.json");

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "lore-connect-")));
  mkdirSync(join(home, "bin"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", `${join(home, "bin")}:/usr/bin:/bin`);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "claude"));
  vi.stubEnv("CODEX_HOME", join(home, "codex"));
  vi.stubEnv("MEH_HOME", join(home, "meh"));
});

afterEach(async () => {
  await disconnect().catch(() => {});
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("lore connect", () => {
  test("goes in and comes out without a trace", async () => {
    agent("claude", "");
    agent("codex", "");
    mkdirSync(join(home, "claude"));
    const before =
      '{\n  "model": "opus",\n  "permissions": { "deny": ["Read(.env)"] }\n}\n';
    writeFileSync(settings(), before);
    mkdirSync(join(home, "meh"));

    const result = await connect();
    expect(result.agents).toEqual([
      { agent: "Claude Code", ok: true },
      { agent: "Codex", ok: true },
    ]);
    expect(result.meh).toMatch(/ mcp$/);
    const [, root] = log()[0].split("marketplace add ");
    expect(log()).toEqual([
      `claude plugin marketplace add ${root}`,
      "claude plugin install lore@lore",
      `codex plugin marketplace add ${root}`,
      "codex plugin add lore@lore",
    ]);
    const plugin = JSON.parse(
      readFileSync(
        join(root, "plugins/lore/.claude-plugin/plugin.json"),
        "utf8",
      ),
    );
    expect(plugin.mcpServers.lore).toMatchObject({
      command: process.execPath,
      env: { CODEX_HOME: join(home, "codex") },
      omit_tools_from: ["deferred"],
    });
    expect(plugin.mcpServers.lore.args.at(-1)).toBe("mcp");
    expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual({
      model: "opus",
      permissions: { deny: ["Read(.env)"], allow: [RULE] },
    });
    expect(isConnected()).toBe(true);

    expect((await disconnect()).agents.every((a) => a.ok)).toBe(true);
    expect(log().slice(4)).toEqual([
      "claude plugin uninstall lore@lore",
      "claude plugin marketplace remove lore",
      "codex plugin remove lore@lore",
      "codex plugin marketplace remove lore",
    ]);
    expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual(
      JSON.parse(before),
    );
    expect(isConnected()).toBe(false);
  });

  test("one agent that fails does not stop the other", async () => {
    agent("claude", "echo 'plugins are off' >&2; exit 3");
    agent("codex", "");
    const { agents } = await connect();
    expect(agents).toEqual([
      {
        agent: "Claude Code",
        ok: false,
        error: expect.stringContaining("plugins are off"),
      },
      { agent: "Codex", ok: true },
    ]);
    expect(existsSync(settings())).toBe(false);
  });

  test("settings that are not JSON are left alone", async () => {
    agent("claude", "");
    mkdirSync(join(home, "claude"));
    writeFileSync(settings(), "{ oops");
    const { agents } = await connect();
    expect(agents[0]).toMatchObject({ agent: "Claude Code", ok: false });
    expect(readFileSync(settings(), "utf8")).toBe("{ oops");
  });
});

test("the permission rule leaves settings of an unexpected shape alone", () => {
  for (const config of [
    { permissions: [] },
    { permissions: "x" },
    { permissions: { allow: "x" } },
  ]) {
    const text = JSON.stringify(config);
    expect(editPermission(text, config, true)).toBe(text);
  }
  const rules = { permissions: { allow: ["Bash(ls)", RULE] } };
  const text = JSON.stringify(rules);
  expect(editPermission(text, rules, true)).toBe(text);
  expect(JSON.parse(editPermission(text, rules, false))).toEqual({
    permissions: { allow: ["Bash(ls)"] },
  });
});

test("agents get a command that is still there tomorrow", () => {
  expect(loreCommand(true, "/opt/lore")).toEqual({
    command: "/opt/lore",
    args: [],
  });
  expect(loreCommand(false, "/bin/node", "/usr/bin/lore")).toEqual({
    command: "/bin/node",
    args: ["/usr/bin/lore"],
  });
  expect(() =>
    loreCommand(false, "/bin/node", "/home/u/.npm/_npx/1/bin/lore"),
  ).toThrow("temporary");
});
