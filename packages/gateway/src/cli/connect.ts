/**
 * `lore connect`: gives Claude Code and Codex the recall tool of `lore mcp`.
 *
 * The agents' own commands do the work, so their settings stay theirs. One
 * plugin folder serves both, since Codex also reads Claude Code's format.
 * Nothing is routed through a proxy, and the agents run as they did before.
 */
import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  claudeConfigDir,
  dataDir,
  findSessionFiles,
  importSessionFiles,
  mehHome,
} from "@loreai/core";
import {
  atomicWriteTrustedFile,
  deleteJsonConfigValue,
  ensureTrustedDirectory,
  readJsonConfigFileIfExists,
  setJsonConfigValue,
} from "./json-config";
import { ValidationError } from "./lib/errors";
import { VERSION } from "./version";

const execFileAsync = promisify(execFile);

const PLUGIN = "lore@lore";
/** Lets Claude Code use recall without asking in every project. */
const PERMISSION = "mcp__plugin_lore_lore";
const ABOUT =
  "Recall from your earlier Claude Code, Codex and Meh sessions, on this computer";
/** Codex passes on only a few variables, so the ones that move data are named. */
const PASSED_ON = [
  "XDG_DATA_HOME",
  "LORE_DB_PATH",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "MEH_HOME",
];

type AgentName = "claude" | "codex";

const AGENTS: Record<
  AgentName,
  { title: string; remove: string; add: string }
> = {
  claude: { title: "Claude Code", add: "install", remove: "uninstall" },
  codex: { title: "Codex", add: "add", remove: "remove" },
};

export interface AgentOutcome {
  agent: string;
  ok: boolean;
  error?: string;
}

export interface ConnectResult {
  action: "connected" | "disconnected";
  agents: AgentOutcome[];
  /** What to enter in Meh, if Meh is here. */
  meh?: string;
  sessions?: { read: number; left: number };
}

function pluginDir(): string {
  return join(dataDir(), "agent-plugin");
}

/** Whether `lore connect` was used, also when it only got half way. */
export function isConnected(): boolean {
  return existsSync(pluginDir());
}

/** The command that starts this installation of Lore from any directory. */
export function loreCommand(
  sea: boolean,
  execPath = process.execPath,
  script = process.argv[1],
): { command: string; args: string[] } {
  if (sea) return { command: execPath, args: [] };
  if (!script || /[\\/]_npx[\\/]/.test(script))
    throw new ValidationError({
      message:
        "Lore runs from a temporary folder here, which the agents could not find later.",
      tryCommand: "npm install -g @loreai/gateway && lore connect",
    });
  return { command: execPath, args: [resolve(script)] };
}

function isSeaBinary(): boolean {
  try {
    const sea = require("node:sea") as { isSea?: () => boolean };
    return typeof sea.isSea === "function" ? sea.isSea() : false;
  } catch {
    return false;
  }
}

function findProgram(name: string): string | undefined {
  const suffixes =
    process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  const folders = [
    ...(process.env.PATH ?? "").split(delimiter),
    // Where the installers put them, for a shell that was not restarted.
    join(homedir(), ".local", "bin"),
    join(homedir(), ".claude", "local"),
  ];
  for (const folder of folders.filter(Boolean))
    for (const suffix of suffixes) {
      const path = join(folder, name + suffix);
      try {
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) return path;
      } catch {
        // Not here.
      }
    }
  return undefined;
}

async function run(program: string, args: string[]): Promise<void> {
  try {
    const child = execFileAsync(program, args, {
      timeout: 60_000,
      // Node starts .cmd files only through a shell. No argument is user input
      // except our own data folder's path.
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(program),
    });
    child.child.stdin?.end();
    await child;
  } catch (error) {
    const { stderr, stdout, message } = error as Error & {
      stderr?: string;
      stdout?: string;
    };
    const said = stderr?.trim() || stdout?.trim() || message;
    throw new Error(`\`${args.join(" ")}\` failed: ${said}`, { cause: error });
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writePlugin(lore: { command: string; args: string[] }): string {
  const root = pluginDir();
  const author = { name: "BYK", url: "https://github.com/BYK/loreai" };
  const env = Object.fromEntries(
    PASSED_ON.flatMap((name) => {
      const value = process.env[name];
      return value ? [[name, resolve(value)]] : [];
    }),
  );
  writeJson(join(root, ".claude-plugin", "marketplace.json"), {
    name: "lore",
    description: ABOUT,
    owner: author,
    plugins: [{ name: "lore", source: "./plugins/lore", description: ABOUT }],
  });
  writeJson(join(root, "plugins", "lore", ".claude-plugin", "plugin.json"), {
    name: "lore",
    version: VERSION,
    description: ABOUT,
    author,
    mcpServers: {
      lore: {
        command: lore.command,
        args: [...lore.args, "mcp"],
        ...(Object.keys(env).length > 0 ? { env } : {}),
        // Codex then lists recall up front and not behind its tool search. In
        // Claude Code, the tool itself asks for that.
        omit_tools_from: ["deferred"],
      },
    },
  });
  return root;
}

/** Adds or removes our rule. Leaves a file of an unexpected shape alone. */
export function editPermission(
  text: string,
  config: unknown,
  add: boolean,
): string {
  const permissions = (config as { permissions?: unknown }).permissions;
  const allow = (permissions as { allow?: unknown } | undefined)?.allow;
  const usable =
    (permissions === undefined ||
      (permissions !== null &&
        typeof permissions === "object" &&
        !Array.isArray(permissions))) &&
    (allow === undefined || Array.isArray(allow));
  if (!usable) return text;
  const rules: unknown[] = Array.isArray(allow) ? allow : [];
  if (rules.includes(PERMISSION) === add) return text;
  if (add)
    return setJsonConfigValue(
      text,
      ["permissions", "allow"],
      [...rules, PERMISSION],
    );
  const kept = rules.filter((rule) => rule !== PERMISSION);
  if (kept.length > 0)
    return setJsonConfigValue(text, ["permissions", "allow"], kept);
  return deleteJsonConfigValue(
    text,
    Object.keys(permissions as object).length > 1
      ? ["permissions", "allow"]
      : ["permissions"],
  );
}

function updateClaudePermission(add: boolean): void {
  const file = join(claudeConfigDir(), "settings.json");
  const current = readJsonConfigFileIfExists(file);
  if (!current && !add) return;
  const before = current?.text ?? "{}\n";
  const after = editPermission(before, current?.config ?? {}, add);
  if (after === before) return;
  ensureTrustedDirectory(claudeConfigDir());
  atomicWriteTrustedFile(file, after, {
    expectedIdentity: current?.identity ?? null,
  });
}

async function attempt(
  title: string,
  steps: ReadonlyArray<() => Promise<void> | void>,
  keepGoing: boolean,
): Promise<AgentOutcome> {
  const errors: string[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!keepGoing) break;
    }
  }
  return errors.length > 0
    ? { agent: title, ok: false, error: errors.join("\n") }
    : { agent: title, ok: true };
}

function installedAgents(): Array<[AgentName, string]> {
  return (Object.keys(AGENTS) as AgentName[]).flatMap(
    (name): Array<[AgentName, string]> => {
      const program = findProgram(name);
      return program ? [[name, program]] : [];
    },
  );
}

export async function connect(
  onProgress?: (done: number, total: number) => void,
  patienceMs = 30_000,
): Promise<ConnectResult> {
  const lore = loreCommand(isSeaBinary());
  const plugin = writePlugin(lore);
  const agents: AgentOutcome[] = [];
  for (const [name, program] of installedAgents()) {
    const { title, add } = AGENTS[name];
    agents.push(
      await attempt(
        title,
        [
          () => run(program, ["plugin", "marketplace", "add", plugin]),
          () => run(program, ["plugin", add, PLUGIN]),
          () => {
            if (name === "claude") updateClaudePermission(true);
          },
        ],
        false,
      ),
    );
  }
  const read = await importSessionFiles(findSessionFiles(), {
    deadline: Date.now() + patienceMs,
    onProgress,
  });
  const words = [lore.command, ...lore.args, "mcp"];
  return {
    action: "connected",
    agents,
    ...(existsSync(mehHome())
      ? {
          meh: words
            .map((word) => (/\s/.test(word) ? `"${word}"` : word))
            .join(" "),
        }
      : {}),
    sessions: { read: read.files, left: read.left },
  };
}

/** Takes the plugin out again. What Lore has learned stays. */
export async function disconnect(): Promise<ConnectResult> {
  const agents: AgentOutcome[] = [];
  for (const [name, program] of installedAgents()) {
    const { title, remove } = AGENTS[name];
    agents.push(
      await attempt(
        title,
        [
          () => run(program, ["plugin", remove, PLUGIN]),
          () => run(program, ["plugin", "marketplace", "remove", "lore"]),
          () => {
            if (name === "claude") updateClaudePermission(false);
          },
        ],
        true,
      ),
    );
  }
  if (agents.every((agent) => agent.ok))
    rmSync(pluginDir(), { recursive: true, force: true });
  return { action: "disconnected", agents };
}
