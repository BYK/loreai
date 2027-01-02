/**
 * Lore's promise: our server never holds or logs anything a person wrote that it can read.
 *
 * This puts a known phrase into everything that sync sends, uses the real sync engine and
 * team functions against a real Postgres + PostgREST, and then looks for the phrase in all
 * that left the device: the requests, every row on the server, and the server's logs, which
 * are set to record each statement with its values. The keys, the passphrase, the recovery
 * code and the invite link must not turn up either.
 *
 * A new synced text column fails "plants the phrase in every column", until it is either
 * encrypted and planted here, or listed in READABLE with the reason.
 *
 * Needs Docker. Run:
 *   LORE_INTEGRATION=1 pnpm exec vitest run packages/gateway/test/marker-phrase.integration.test.ts
 */
import { execFileSync } from "node:child_process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  crypto,
  db,
  ensureProject,
  keystore,
  ltm,
  setProjectScope,
  syncData,
  teamKeys,
} from "@loreai/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proposePromotionService } from "../src/promotions";
import { syncOnce } from "../src/sync";
import { createTeam, createTeamInvite } from "../src/team";
import { findLeaks } from "./helpers/find-leaks";
import { loopbackRequest } from "./helpers/loopback-request";
import { type PgHarness, startPgHarness } from "./helpers/pg-harness";

let signedIn: { uid: string; client: SupabaseClient } | null = null;
vi.mock("../src/supabase", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/supabase")>()),
  getCurrentUser: () =>
    Promise.resolve(signedIn ? { user_id: signedIn.uid } : null),
  loadPersistedSession: () => (signedIn ? { user_id: signedIn.uid } : null),
  getAuthedClient: () => Promise.resolve(signedIn?.client ?? null),
}));

function dockerReady(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

const SKIP = process.env.LORE_INTEGRATION !== "1" || !dockerReady();

const MARKER = "zqmarkerphrase7x4k";
const PASSPHRASE = `${MARKER} passphrase`;
const RECOVERY_CODE = `${MARKER} recovery code`;
const FAST_KDF = { t: 1, m: 256, p: 1 } as const;

/** Hold only keys and wraps, checked by looking for the keys themselves. */
const KEY_TABLES = new Set(["account_escrow", "scope_keys"]);

/** Synced text columns that the server can read, on purpose. */
const READABLE: Record<string, string[]> = {
  // Random ids.
  projects: ["id"],
  // Ids, and settings with a fixed set of values. `metadata` has a commit id, the
  // semantic-lint level, and ids and a time from a resolved conflict.
  knowledge: [
    "id",
    "project_id",
    "source_session",
    "category",
    "sensitivity",
    "promotion_status",
    "metadata",
    "created_by",
    "updated_by",
  ],
  knowledge_meta: ["logical_id"],
  knowledge_meta_crdt: ["logical_id", "replica_id"],
  knowledge_entity_refs: ["knowledge_id", "entity_id"],
  // Ids, the kind of thing, and where Lore learned it from.
  entities: ["id", "project_id", "entity_type"],
  entity_aliases: ["id", "entity_id", "alias_type", "source"],
  entity_relations: ["id", "entity_a", "entity_b", "source"],
  // Ids, and which model wrote it.
  distillations: [
    "id",
    "project_id",
    "session_id",
    "source_ids",
    "call_type",
    "worker_provider_id",
    "worker_model_id",
  ],
  temporal_messages: ["id", "project_id", "session_id", "role"],
};

const contentTables = () =>
  syncData
    .syncedTablesFor("max")
    .filter((table) => !table.pullOnly && !KEY_TABLES.has(table.table));

/** The synced text columns of a table that READABLE doesn't list. */
function privateColumns(table: string): string[] {
  const text = new Set(
    (
      db().query(`PRAGMA table_info(${table})`).all() as Array<{
        name: string;
        type: string;
      }>
    )
      .filter((column) => column.type === "TEXT")
      .map((column) => column.name),
  );
  return syncData
    .syncedColumns(table)
    .filter((column) => text.has(column) && !READABLE[table]?.includes(column));
}

let h: PgHarness;
let secrets: Record<string, string | Uint8Array>;
const sent: Array<{ target: string; body: string; all: string }> = [];

/** A client for `uid` that keeps a copy of everything it sends. */
function recordingClient(uid: string): SupabaseClient {
  const jwt = h.userJwt(uid);
  const send = async (input: RequestInfo | URL, init?: RequestInit) => {
    // PostgREST serves tables at the root, without Supabase's /rest/v1.
    const request = new Request(input, init);
    const body = await request.clone().text();
    const headers = JSON.stringify([...request.headers]);
    sent.push({
      target:
        request.method === "POST"
          ? new URL(request.url).pathname.replace("/rest/v1/", "")
          : "",
      body,
      all: `${request.method} ${request.url}\n${headers}\n${body}`,
    });
    return loopbackRequest(request.url.replace("/rest/v1", ""), {
      method: request.method,
      headers: request.headers,
      body: body === "" ? null : body,
    });
  };
  return createClient(h.restUrl as string, jwt, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: { Authorization: `Bearer ${jwt}` },
      fetch: send as typeof fetch,
    },
  });
}

/** Every row of every table on the server, one per line. */
async function serverRows(): Promise<string> {
  const { rows: tables } = await h.client.query(
    `select format('%I.%I', table_schema, table_name) as name
       from information_schema.tables
      where table_type = 'BASE TABLE'
        and table_schema not in ('pg_catalog', 'information_schema')`,
  );
  const dump: string[] = [];
  for (const { name } of tables) {
    const { rows } = await h.client.query(
      `select to_jsonb(t)::text as row from ${name} t`,
    );
    dump.push(...rows.map((r) => `${name} ${r.row}`));
  }
  return dump.join("\n");
}

function insert(table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  db()
    .query(
      `INSERT INTO ${table} (${columns.join(", ")})
       VALUES (${columns.map(() => "?").join(", ")})`,
    )
    .run(...(Object.values(row) as string[]));
}

function createProject(name: string): string {
  const path = `/tmp/${MARKER}/${name}`;
  const id = ensureProject(path, `${MARKER} ${name}`);
  db()
    .query("UPDATE projects SET git_remote = ? WHERE id = ?")
    .run(`github.com/${MARKER}/${name}`, id);
  return id;
}

/** A row in every content table, with the phrase in each column that isn't readable. */
function plantPersonalData(): void {
  const project = createProject("personal");
  const now = Date.now();
  const times = { created_at: now, updated_at: now };
  const phrase = (column: string) => `${MARKER} in ${column}`;
  const metadata = JSON.stringify({ note: phrase("metadata") });

  const knowledge = ltm.create({
    projectPath: `/tmp/${MARKER}/personal`,
    scope: "project",
    category: "decision",
    title: phrase("knowledge title"),
    content: phrase("knowledge content"),
  });
  for (const id of ["entity-1", "entity-2"]) {
    insert("entities", {
      id,
      project_id: project,
      entity_type: "person",
      canonical_name: phrase(id),
      metadata,
      ...times,
    });
  }
  insert("entity_aliases", {
    id: "alias-1",
    entity_id: "entity-1",
    alias_type: "email",
    alias_value: `${MARKER}@example.com`,
    source: "curator",
    created_at: now,
  });
  insert("entity_relations", {
    id: "relation-1",
    entity_a: "entity-1",
    entity_b: "entity-2",
    relation: phrase("relation"),
    metadata,
    source: "curator",
    ...times,
  });
  insert("knowledge_entity_refs", {
    knowledge_id: knowledge,
    entity_id: "entity-1",
  });
  insert("temporal_messages", {
    id: "message-1",
    project_id: project,
    session_id: "session-1",
    role: "user",
    content: phrase("message"),
    metadata,
    created_at: now,
  });
  insert("distillations", {
    id: "distillation-1",
    project_id: project,
    session_id: "session-1",
    narrative: phrase("narrative"),
    facts: phrase("facts"),
    observations: phrase("observations"),
    source_ids: JSON.stringify(["message-1"]),
    created_at: now,
  });
}

/** Share one entry with a team, propose another, and invite someone in both ways. */
async function useTeam(uid: string, client: SupabaseClient) {
  const scope = await createTeam(client, "Marker team");
  setProjectScope(createProject("team"), scope);
  const create = (title: string) =>
    ltm.create({
      projectPath: `/tmp/${MARKER}/team`,
      scope: "project",
      category: "decision",
      title: `${MARKER} ${title}`,
      content: `${MARKER} content of ${title}`,
    });
  expect(ltm.approveForTeam(create("shared"), uid)).toBe(true);
  const proposed = create("proposed");
  const version = ltm.teamPromotionCandidate(proposed)?.versionId as string;
  const proposal = await proposePromotionService(proposed, version);
  expect(proposal).toMatchObject({ ok: true });
  const invites = [
    await createTeamInvite(client, scope),
    await createTeamInvite(client, scope, "editor", undefined, {
      offline: true,
    }),
  ];
  return { scope, invites };
}

beforeAll(async () => {
  if (SKIP) return;
  h = await startPgHarness({ postgrest: true });
  // Log every statement with its parameters, as a server with verbose logs would.
  await h.client.query("alter system set log_statement = 'all'");
  await h.client.query("select pg_reload_conf()");

  const uid = await h.createUser("marker@test.dev");
  await h.asService((c) =>
    c.query("update public.profiles set tier = 'pro' where id = $1", [uid]),
  );
  const client = recordingClient(uid);
  signedIn = { uid, client };

  keystore.setPassphrase(PASSPHRASE, {
    recoveryCode: RECOVERY_CODE,
    params: FAST_KDF,
  });
  syncData.enableSync("basic");
  await syncOnce(); // learns about the pro plan
  expect(syncData.currentSyncTier()).toBe("pro");
  syncData.enableSync("pro");
  plantPersonalData();
  const { scope, invites } = await useTeam(uid, client);
  const result = await syncOnce();
  expect(result).toMatchObject({ skipped: 0 });
  expect(result.quotaHit).toBeUndefined();

  const personalKeys = await keystore.loadPersonalScopeKeys(uid);
  const team = await teamKeys.loadTeamKeys(scope, uid);
  secrets = {
    phrase: MARKER,
    "account secret key": keystore.getAccountIdentity().secretKey,
  };
  for (const [epoch, key] of personalKeys.deks)
    secrets[`personal key ${epoch}`] = key;
  for (const [epoch, key] of team.deks) secrets[`team key ${epoch}`] = key;
  invites.forEach(({ token }, i) => {
    const secret = token.split(".").at(-1) as string;
    secrets[`invite secret ${i}`] = new Uint8Array(
      Buffer.from(secret, "base64url"),
    );
  });
}, 240_000);

afterAll(async () => {
  if (h) await h.stop();
});

function expectNoSecrets(text: string): void {
  for (const [name, secret] of Object.entries(secrets))
    expect(findLeaks(text, secret), name).toEqual([]);
}

describe.skipIf(SKIP)(
  "a marker phrase never leaves the device readable",
  () => {
    it("plants the phrase in every column that isn't meant to be readable", () => {
      for (const { table } of contentTables()) {
        for (const column of privateColumns(table)) {
          const planted = db()
            .query(`SELECT 1 FROM ${table} WHERE ${column} LIKE ? LIMIT 1`)
            .get(`%${MARKER}%`);
          expect(planted, `${table}.${column}`).toBeTruthy();
        }
      }
    });

    it("sends every planted column, encrypted", () => {
      for (const { table } of contentTables()) {
        for (const column of privateColumns(table)) {
          const values = sent
            .filter((request) => request.target === table)
            .flatMap((request) => JSON.parse(request.body))
            .map((row) => row[column])
            .filter((value) => typeof value === "string" && value !== "");
          expect(values, `${table}.${column}`).not.toHaveLength(0);
          for (const value of values) {
            const bytes = Buffer.from(value, "base64");
            expect(crypto.isEnvelope(bytes), `${table}.${column}`).toBe(true);
          }
        }
      }
      for (const call of ["rpc/propose_promotion", "rpc/create_scope_invite"])
        expect(sent.map((request) => request.target)).toContain(call);
    });

    it("is not in any request", () => {
      const requests = sent.map((request) => request.all).join("\n");
      expect(requests).toContain("entity-1"); // the recording works
      expectNoSecrets(requests);
    });

    it("is not in any row on the server", async () => {
      const rows = await serverRows();
      expect(rows).toContain("entity-1");
      expectNoSecrets(rows);
    });

    it("is not in the server's logs", async () => {
      const logs = await h.logs();
      expect(logs).toContain("entity-1"); // the logs do hold the values sent
      expectNoSecrets(logs);
    });

    it("would be found if it were there", async () => {
      await h.asUser(signedIn?.uid as string, (c) =>
        c.query(
          "update public.entities set canonical_name = $1 where id = 'entity-1'",
          [Buffer.from(`a ${MARKER}`).toString("base64")],
        ),
      );
      expect(findLeaks(await serverRows(), MARKER)).not.toEqual([]);
      await vi.waitFor(async () =>
        expect(findLeaks(await h.logs(), MARKER)).not.toEqual([]),
      );
    });
  },
);
