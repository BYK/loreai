/**
 * Unit coverage for the `lore team` orchestration (E-4c-4, #827). Runs WITHOUT Docker (the Tier-2
 * end-to-end lives in team.integration.test.ts): a lightweight mock `SupabaseClient` (rpc + select)
 * plus the REAL keystore against the test SQLite exercises every branch — RPC error paths, who gets
 * the team's keys (confirmed teammates only), and the remove→rotate→re-wrap flow.
 */
import {
  crypto,
  db,
  ensureProject,
  keystore,
  projectScope,
  setKV,
  setProjectScope,
  syncData,
  teamKeys,
} from "@loreai/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SELF = "self-user-id";
const MEMBER = "member-user-id";

// Controllable local session (drives selfUserId()).
let currentUser: { user_id: string } | null = { user_id: SELF };
vi.mock("../src/supabase", () => ({
  getCurrentUser: () => Promise.resolve(currentUser),
}));
// No-op spies: only what team.ts calls.
vi.mock("../src/sync", () => ({
  publishIdentityPub: vi.fn().mockResolvedValue(undefined),
  pullOnce: vi.fn().mockResolvedValue({ pulled: 0 }),
  refreshRegistryMirror: vi.fn().mockResolvedValue(undefined),
}));

import { publishIdentityPub, pullOnce } from "../src/sync";
import {
  acceptTeamInvite,
  addTeamMember,
  approveDomainJoin,
  claimOrgDomain,
  createTeam,
  createTeamInvite,
  discoverGitHubContributors,
  distinctContributors,
  identityLabel,
  listTeams,
  membersWithoutKey,
  rejectDomainJoin,
  removeTeamMember,
  replaceTeamKey,
  requestDomainJoin,
  setTeamRole,
  teamMembers,
  teamMemberProfiles,
  TeamRpcError,
} from "../src/team";
import { fakeTeamServer } from "./helpers/team-server";

interface ClientOpts {
  scopeId?: string;
  newEpoch?: number;
  epoch?: number | (() => number);
  members?: { user_id: string; role: string }[]; // scope_members rows
  listRows?: Record<string, unknown>[]; // listTeams embed rows
  membersErr?: { message: string; code?: string };
  rpc?: (
    name: string,
    params: Record<string, unknown>,
  ) => {
    data?: unknown;
    error?: { message: string; code?: string } | null;
  } | null;
}

function makeClient(opts: ClientOpts = {}) {
  const epoch = () =>
    typeof opts.epoch === "function" ? opts.epoch() : (opts.epoch ?? 0);
  const server = fakeTeamServer({
    rpc(name, params) {
      const override = opts.rpc?.(name, params);
      if (override) return override;
      if (name === "create_team") return { data: opts.scopeId ?? "scope-uuid" };
      if (name === "remove_scope_member_rotating")
        return { data: opts.newEpoch ?? epoch() + 1 };
      return null;
    },
    tables: {
      scopes: () => ({ data: { key_epoch: epoch() } }),
      scope_members: () =>
        opts.membersErr
          ? { error: opts.membersErr }
          : { data: opts.listRows ?? opts.members ?? [] },
    },
  });
  server.userId = SELF;
  return Object.assign(server.client, {
    rpcCalls: server.rpcCalls,
    queries: server.queries,
    inserted: server.wraps,
    proofs: server.proofs,
    /** What a function was last called with. */
    called: (name: string) =>
      server.rpcCalls.findLast((call) => call.name === name)?.params,
  });
}

const FAST = { t: 1, m: 256, p: 1 } as const;
const teammate = crypto.generateIdentityKeypair();
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** Opens what a teammate got, as their device would after confirming us. */
function openAs(
  person: typeof teammate,
  row: { wrapped_dek: string } | undefined,
  scopeId: string,
  memberUserId: string,
  keyEpoch: number,
): Promise<Map<number, Uint8Array>> {
  return crypto.unwrapTeamKeys(
    person.secretKey,
    keystore.getAccountIdentity().publicKey,
    new Uint8Array(Buffer.from(row?.wrapped_dek ?? "", "base64")),
    { scopeId, memberUserId, keyEpoch },
  );
}

function wraps(scopeId: string): { member: string; epoch: number }[] {
  return (
    db()
      .query(
        "SELECT member_user_id AS m, key_epoch AS e FROM scope_keys WHERE scope_id = ? ORDER BY member_user_id, key_epoch",
      )
      .all(scopeId) as { m: string; e: number }[]
  ).map((r) => ({ member: r.m, epoch: r.e }));
}

beforeEach(() => {
  currentUser = { user_id: SELF };
  keystore.lock();
  db().exec(
    "DELETE FROM account_identity; DELETE FROM account_escrow; DELETE FROM scope_keys;" +
      " DELETE FROM kv_meta WHERE key LIKE 'sync.team%'",
  );
  setKV("sync.enabled", "0"); // no capture noise
  keystore.setPassphrase("pw", { params: FAST });
  vi.mocked(publishIdentityPub).mockClear();
  vi.mocked(pullOnce).mockClear();
});

describe("createTeam", () => {
  it("calls create_team, publishes a first key wrapped to self@0, returns the scope id", async () => {
    const c = makeClient({ scopeId: "s-1" });
    const scope = await createTeam(c, "Rockets");
    expect(scope).toBe("s-1");
    expect(c.rpcCalls[0]).toEqual({
      name: "create_team",
      params: { p_name: "Rockets" },
    });
    expect(c.inserted).toMatchObject([
      { scope_id: "s-1", member_user_id: SELF, key_epoch: 0 },
    ]);
    expect(wraps("s-1")).toEqual([{ member: SELF, epoch: 0 }]);
    // and vouches for our own key, for teammates and our other devices
    expect(c.proofs).toMatchObject([
      { scope_id: "s-1", key_epoch: 0, user_id: SELF, maker: "team" },
    ]);
  });

  it("throws on an RPC error", async () => {
    const c = makeClient({
      rpc: (n) =>
        n === "create_team" ? { data: null, error: { message: "boom" } } : null,
    });
    await expect(createTeam(c, "X")).rejects.toThrow(/create_team: boom/);
  });
});

describe("addTeamMember", () => {
  const members = [
    { user_id: SELF, role: "admin" },
    { user_id: MEMBER, role: "editor" },
  ];

  it("adds a member and gives them nothing until they opened a link", async () => {
    const c = makeClient({ scopeId: "s-2", members });
    await createTeam(c, "T");
    expect((await addTeamMember(c, "s-2", MEMBER)).wrapped).toBe(false);
    expect(c.called("add_scope_member")).toEqual({
      p_scope: "s-2",
      p_user: MEMBER,
      p_role: "editor",
    });
    expect(c.inserted.map((w) => w.member_user_id)).toEqual([SELF]);
  });

  it("gives the keys to someone whose key this device knows", async () => {
    const c = makeClient({ scopeId: "s-2c", members });
    await createTeam(c, "T");
    teamKeys.confirmKey("s-2c", MEMBER, teammate.publicKey);
    expect((await addTeamMember(c, "s-2c", MEMBER)).wrapped).toBe(true);
    const row = c.inserted.find((w) => w.member_user_id === MEMBER);
    expect([
      ...(await openAs(teammate, row, "s-2c", MEMBER, 0)).keys(),
    ]).toEqual([0]);
  });

  it("passes a non-default role through", async () => {
    const c = makeClient({ scopeId: "s-2b", members });
    await createTeam(c, "T");
    await addTeamMember(c, "s-2b", MEMBER, "admin");
    expect(c.called("add_scope_member")?.p_role).toBe("admin");
  });

  it("throws on an add_scope_member RPC error", async () => {
    const c = makeClient({
      rpc: (n) =>
        n === "add_scope_member"
          ? { data: null, error: { message: "denied" } }
          : null,
    });
    await expect(addTeamMember(c, "s", MEMBER)).rejects.toThrow(
      /add_scope_member: denied/,
    );
  });
});

type SentWrap = { member_user_id: string; wrapped_dek: string };

describe("replaceTeamKey", () => {
  it("gives the new key to confirmed teammates who are still in the team", async () => {
    const c = makeClient({
      scopeId: "r-1",
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: "other", role: "editor" },
        { user_id: MEMBER, role: "viewer" },
      ],
      rpc: (name) =>
        name === "replace_scope_key" ? { data: 1, error: null } : null,
    });
    await createTeam(c, "T");
    teamKeys.confirmKey("r-1", MEMBER, teammate.publicKey);
    teamKeys.confirmKey("r-1", "left", teammate.publicKey);
    expect(await replaceTeamKey(c, "r-1")).toEqual({
      keyEpoch: 1,
      recipients: [MEMBER],
      withoutKey: ["other"],
    });
    const sent = c.called("replace_scope_key") as { p_wraps: SentWrap[] };
    expect(sent).toMatchObject({ p_scope: "r-1", p_expected_epoch: 0 });
    expect(sent.p_wraps.map((w) => w.member_user_id)).toEqual([SELF, MEMBER]);
    // Vouched for under the new key, so that other admins know them too.
    expect(
      c.proofs.filter((p) => p.key_epoch === 1).map((p) => p.user_id),
    ).toEqual([SELF, MEMBER]);
  });

  it("refuses a key number the team already had", async () => {
    const c = makeClient({
      scopeId: "r-2",
      members: [{ user_id: SELF, role: "admin" }],
    });
    await createTeam(c, "T");
    await replaceTeamKey(c, "r-2");
    await expect(replaceTeamKey(c, "r-2")).rejects.toThrow(/key count/);
  });
});

describe("removeTeamMember", () => {
  it("atomically removes and re-wraps the fresh DEK to the remaining members", async () => {
    const c = makeClient({
      scopeId: "s-4",
      newEpoch: 1,
      epoch: 0,
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: MEMBER, role: "viewer" },
      ],
    });
    await createTeam(c, "T");
    const r = await removeTeamMember(c, "s-4", MEMBER);
    expect(r).toEqual({
      newEpoch: 1,
      rewrapped: 1,
      skipped: [],
      unlinkedProjects: 0,
    });
    expect(
      c.rpcCalls.filter((x) => x.name === "remove_scope_member_rotating"),
    ).toHaveLength(1);
    expect(c.called("remove_scope_member_rotating")).toMatchObject({
      p_scope: "s-4",
      p_user: MEMBER,
      p_expected_epoch: 0,
      p_expected_role: "viewer",
      p_wraps: [
        {
          member_user_id: SELF,
          wrapped_dek: expect.any(String),
        },
      ],
    });
    expect(wraps("s-4")).toEqual([
      { member: SELF, epoch: 0 },
      { member: SELF, epoch: 1 }, // fresh epoch-1 wrap for the survivor
    ]);
  });

  it("gives an unconfirmed remaining member no key, only word that there is a new one", async () => {
    const c = makeClient({
      scopeId: "s-5",
      newEpoch: 1,
      epoch: 0,
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: "other", role: "editor" },
        { user_id: MEMBER, role: "viewer" },
      ],
    });
    await createTeam(c, "T");
    const r = await removeTeamMember(c, "s-5", MEMBER);
    expect(c.called("remove_scope_member_rotating")?.p_wraps).toContainEqual({
      member_user_id: "other",
      wrapped_dek: Buffer.from(teamKeys.NO_KEY_YET).toString("base64"),
    });
    expect(r.newEpoch).toBe(1);
    expect(r.rewrapped).toBe(1); // only self
    expect(r.skipped).toEqual(["other"]);
  });

  it("does not persist partial local wraps when a member wrap fails", async () => {
    const c = makeClient({
      scopeId: "s-wrap-failure",
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: "other", role: "editor" },
        { user_id: "broken-key", role: "editor" },
        { user_id: MEMBER, role: "viewer" },
      ],
    });
    await createTeam(c, "T");
    teamKeys.confirmKey("s-wrap-failure", "other", teammate.publicKey);
    teamKeys.confirmKey("s-wrap-failure", "broken-key", new Uint8Array(1));
    await expect(
      removeTeamMember(c, "s-wrap-failure", MEMBER),
    ).rejects.toThrow();
    expect(
      c.rpcCalls.some((call) => call.name === "remove_scope_member_rotating"),
    ).toBe(false);
    expect(wraps("s-wrap-failure")).toEqual([{ member: SELF, epoch: 0 }]);
  });

  it("does not persist local wraps when the atomic RPC fails", async () => {
    const c = makeClient({
      scopeId: "s-rpc-failure",
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: MEMBER, role: "viewer" },
      ],
      rpc: (name) =>
        name === "remove_scope_member_rotating"
          ? {
              data: null,
              error: { message: "network down", code: "FetchError" },
            }
          : null,
    });
    await createTeam(c, "T");
    await expect(removeTeamMember(c, "s-rpc-failure", MEMBER)).rejects.toThrow(
      /remove_scope_member_rotating: network down/,
    );
    expect(wraps("s-rpc-failure")).toEqual([{ member: SELF, epoch: 0 }]);
  });

  it("retries the whole removal once after an epoch conflict", async () => {
    let epoch = 0;
    let attempts = 0;
    const c = makeClient({
      scopeId: "s-retry",
      epoch: () => epoch,
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: "other", role: "editor" },
        { user_id: MEMBER, role: "viewer" },
      ],
      rpc: (name, params) => {
        if (name !== "remove_scope_member_rotating") return null;
        attempts++;
        if (attempts === 1) {
          epoch = 1;
          return {
            data: null,
            error: {
              message: "team key changed concurrently; retry",
              code: "40001",
            },
          };
        }
        expect(params.p_expected_epoch).toBe(1);
        return { data: 2, error: null };
      },
    });
    await createTeam(c, "T");
    teamKeys.confirmKey("s-retry", "other", teammate.publicKey);
    teamKeys.confirmKey("s-retry", MEMBER, teammate.publicKey);
    const result = await removeTeamMember(c, "s-retry", MEMBER);
    expect(teamKeys.confirmedTeammates("s-retry")).toMatchObject([
      { userId: "other", given: 2 }, // and the removed one is forgotten
    ]);
    expect(result.newEpoch).toBe(2);
    expect(attempts).toBe(2);
    expect(
      c.queries.filter(
        (query) => query.table === "scopes" && query.columns === "key_epoch",
      ),
    ).toHaveLength(2);
    expect(
      c.queries.filter((query) => query.table === "scope_members"),
    ).toHaveLength(2);
    expect(wraps("s-retry")).toEqual([
      { member: SELF, epoch: 0 },
      { member: SELF, epoch: 2 },
    ]);
  });

  it("returns a friendly rotation conflict after the retry also serializes", async () => {
    let attempts = 0;
    const c = makeClient({
      scopeId: "s-retry-exhausted",
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: "other", role: "editor" },
        { user_id: MEMBER, role: "viewer" },
      ],
      rpc: (name) => {
        if (name !== "remove_scope_member_rotating") return null;
        attempts++;
        return {
          data: null,
          error: {
            message: "could not serialize access due to concurrent update",
            code: "40001",
          },
        };
      },
    });
    await createTeam(c, "T");

    let caught: unknown;
    try {
      await removeTeamMember(c, "s-retry-exhausted", MEMBER);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamRpcError);
    expect(caught).toMatchObject({
      message:
        "remove_scope_member_rotating: team key changed concurrently; retry",
      code: "40001",
    });
    expect(attempts).toBe(2);
    expect(
      c.rpcCalls.filter((call) => call.name === "remove_scope_member_rotating"),
    ).toHaveLength(2);
  });

  it("recovers the committed wrap through applyRemoteScopeKey after a local crash", async () => {
    let committedWraps: {
      member_user_id: string;
      wrapped_dek: string;
    }[] = [];
    const c = makeClient({
      scopeId: "s-crash",
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: MEMBER, role: "viewer" },
      ],
      rpc: (name, params) => {
        if (name !== "remove_scope_member_rotating") return null;
        committedWraps = params.p_wraps as typeof committedWraps;
        return { data: 1, error: null };
      },
    });
    await createTeam(c, "T");
    const persist = vi
      .spyOn(teamKeys, "storeTeamKey")
      .mockImplementation(async () => {
        throw new Error("simulated process crash after server commit");
      });
    await expect(removeTeamMember(c, "s-crash", MEMBER)).rejects.toThrow(
      "simulated process crash after server commit",
    );
    persist.mockRestore();
    expect(wraps("s-crash")).toEqual([{ member: SELF, epoch: 0 }]);
    const committed = committedWraps[0];
    if (!committed) throw new Error("server did not receive the caller wrap");
    syncData.applyRemoteScopeKey({
      scope_id: "s-crash",
      member_user_id: SELF,
      wrapped_dek: committed.wrapped_dek,
      key_epoch: 1,
      author_id: SELF,
      updated_at: new Date().toISOString(),
    });
    expect(wraps("s-crash")).toContainEqual({ member: SELF, epoch: 1 });
    expect((await teamKeys.loadTeamKeys("s-crash", SELF)).sealingEpoch).toBe(1);
  });

  it("rejects self-removal by a non-admin without changing local scope", async () => {
    const c = makeClient({
      scopeId: "s-editor-cannot-leave",
      members: [
        { user_id: SELF, role: "editor" },
        { user_id: "other-admin", role: "admin" },
      ],
    });
    await createTeam(c, "T");
    const project = ensureProject("/test/team-editor-cannot-leave");
    setProjectScope(project, "s-editor-cannot-leave");

    await expect(
      removeTeamMember(c, "s-editor-cannot-leave", SELF),
    ).rejects.toMatchObject({ code: "42501" });

    expect(projectScope(project)).toBe("s-editor-cannot-leave");
    expect(
      c.rpcCalls.some((call) => call.name === "remove_scope_member_rotating"),
    ).toBe(false);
  });

  it("leaves as an admin without persisting a wrap and unlinks every local project", async () => {
    const c = makeClient({
      scopeId: "s-leave",
      members: [
        { user_id: SELF, role: "admin" },
        { user_id: "other-admin", role: "admin" },
        { user_id: "editor", role: "editor" },
      ],
    });
    await createTeam(c, "T");
    await expect(removeTeamMember(c, "s-leave", SELF)).rejects.toThrow(
      /another admin has to open an invite link/,
    );
    teamKeys.confirmKey("s-leave", "other-admin", teammate.publicKey);
    const projects = [
      ensureProject("/test/team-leave-project"),
      ensureProject("/test/team-leave-project-two"),
    ];
    for (const project of projects) setProjectScope(project, "s-leave");
    const receipt = await removeTeamMember(c, "s-leave", SELF, "admin");
    expect(receipt).toMatchObject({
      unlinkedProjects: 2,
      rewrapped: 1,
      skipped: ["editor"],
      newEpoch: 1,
    });
    expect(projects.map(projectScope)).toEqual([null, null]);
    expect(wraps("s-leave")).toEqual([{ member: SELF, epoch: 0 }]);
    expect(c.called("remove_scope_member_rotating")?.p_wraps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ member_user_id: "other-admin" }),
        expect.objectContaining({ member_user_id: "editor" }),
      ]),
    );
    expect(c.called("remove_scope_member_rotating")?.p_wraps).toEqual(
      expect.not.arrayContaining([
        expect.objectContaining({ member_user_id: SELF }),
      ]),
    );
    expect(c.called("remove_scope_member_rotating")?.p_expected_role).toBe(
      "admin",
    );
  });
});

describe("setTeamRole", () => {
  it("calls set_scope_role", async () => {
    const c = makeClient();
    await setTeamRole(c, "s", MEMBER, "admin", "viewer");
    expect(c.rpcCalls[0]).toEqual({
      name: "set_scope_role",
      params: {
        p_scope: "s",
        p_user: MEMBER,
        p_role: "admin",
        p_expected_role: "viewer",
      },
    });
  });

  it("throws on an RPC error", async () => {
    const c = makeClient({
      rpc: (n) =>
        n === "set_scope_role"
          ? { data: null, error: { message: "last admin" } }
          : null,
    });
    await expect(
      setTeamRole(c, "s", MEMBER, "editor", "viewer"),
    ).rejects.toThrow(/set_scope_role: last admin/);
  });
});

describe("teamMembers", () => {
  it("maps rows to {userId, role}", async () => {
    const c = makeClient({
      members: [
        { user_id: "a", role: "admin" },
        { user_id: "b", role: "editor" },
      ],
    });
    expect(await teamMembers(c, "s")).toEqual([
      { userId: "a", role: "admin" },
      { userId: "b", role: "editor" },
    ]);
  });

  it("throws on a query error", async () => {
    const c = makeClient({ membersErr: { message: "boom" } });
    await expect(teamMembers(c, "s")).rejects.toThrow(/team members: boom/);
  });
});

describe("team member profiles", () => {
  it("uses the scope-authorized profile RPC and label priority", async () => {
    const profiles = [
      {
        user_id: SELF,
        display_name: "Display Name",
        github_login: "handle",
        email: "user@example.test",
      },
    ];
    const client = makeClient({
      rpc: (name) =>
        name === "team_member_profiles"
          ? { data: profiles, error: null }
          : null,
    });

    expect(await teamMemberProfiles(client, "scope-id")).toEqual(profiles);
    expect(client.rpcCalls[0]).toEqual({
      name: "team_member_profiles",
      params: { p_scope: "scope-id" },
    });
    expect(
      identityLabel({
        display_name: "Display Name",
        github_login: "handle",
        email: "user@example.test",
      }),
    ).toBe("Display Name");
    expect(
      identityLabel({
        display_name: null,
        github_login: "handle",
        email: "user@example.test",
      }),
    ).toBe("@handle");
    expect(
      identityLabel({
        display_name: null,
        github_login: null,
        email: "user@example.test",
      }),
    ).toBe("user@example.test");
    expect(
      identityLabel({
        display_name: null,
        github_login: null,
        email: null,
      }),
    ).toBeNull();
  });
});

describe("listTeams", () => {
  it("keeps only kind=team scopes and normalizes the embedded scope (object or array form)", async () => {
    const c = makeClient({
      listRows: [
        { scope_id: "s1", role: "admin", scopes: { name: "T1", kind: "team" } },
        {
          scope_id: "s2",
          role: "member",
          scopes: { name: "P", kind: "personal" },
        },
        {
          scope_id: "s3",
          role: "editor",
          scopes: [{ name: "T3", kind: "team" }],
        },
      ],
    });
    expect(await listTeams(c)).toEqual([
      { scopeId: "s1", name: "T1", role: "admin" },
      { scopeId: "s3", name: "T3", role: "editor" },
    ]);
  });

  it("throws on a query error", async () => {
    const c = makeClient({ membersErr: { message: "boom" } });
    await expect(listTeams(c)).rejects.toThrow(/team list: boom/);
  });

  it("throws 'not logged in' when there is no session", async () => {
    currentUser = null;
    await expect(listTeams(makeClient())).rejects.toThrow(/not logged in/);
  });
});

/** A client whose server hands out this invite. */
const inviteClient = (scopeId: string, members?: ClientOpts["members"]) => {
  let epoch = 0;
  return makeClient({
    scopeId,
    members: members ?? [{ user_id: SELF, role: "admin" }],
    epoch: () => epoch,
    rpc: (name) => {
      if (name === "create_scope_invite") return { data: "cap123" };
      if (name === "replace_scope_key") return { data: ++epoch };
      return null;
    },
  });
};

const secretOf = (token: string) =>
  new Uint8Array(Buffer.from(token.split(".")[1], "base64url"));

describe("createTeamInvite", () => {
  it("puts a secret in the token that the server gets to see only sealed", async () => {
    const c = inviteClient("i-1");
    await createTeam(c, "T");
    const { token, replacedKey } = await createTeamInvite(
      c,
      "i-1",
      "viewer",
      "ada",
    );
    expect(token).toMatch(/^cap123\.[\w-]{43}$/);
    expect(replacedKey).toBe(false);
    expect(c.called("create_scope_invite")).toEqual({
      p_scope: "i-1",
      p_role: "viewer",
      p_hint: "ada",
      p_eph_pub: null,
    });
    const pub = b64(crypto.identityPublicKey(secretOf(token)));
    expect(c.inserted.at(-1)).toMatchObject({
      member_user_id: `eph:${pub}`,
      key_epoch: 0,
    });
    const seen = JSON.stringify([c.rpcCalls, c.inserted, c.proofs]);
    for (const form of ["base64url", "base64", "hex"] as const)
      expect(seen).not.toContain(Buffer.from(secretOf(token)).toString(form));
  });

  it("defaults role to editor and hint to null", async () => {
    const c = inviteClient("i-2");
    await createTeam(c, "T");
    await createTeamInvite(c, "i-2");
    expect(c.called("create_scope_invite")).toMatchObject({
      p_role: "editor",
      p_hint: null,
    });
  });

  it("stores nothing for an invite that the server refused", async () => {
    const c = makeClient({
      scopeId: "i-3",
      rpc: (name) =>
        name === "create_scope_invite"
          ? { error: { message: "only a scope admin may create invites" } }
          : null,
    });
    await createTeam(c, "T");
    await expect(createTeamInvite(c, "i-3")).rejects.toThrow(
      /create_scope_invite: only a scope admin/,
    );
    expect(c.inserted).toHaveLength(1);
  });

  it("offline: wraps the keys to the token", async () => {
    const c = inviteClient("i-4");
    await createTeam(c, "T");
    const { token } = await createTeamInvite(c, "i-4", "editor", undefined, {
      offline: true,
    });
    const publicKey = crypto.identityPublicKey(secretOf(token));
    expect(c.called("create_scope_invite")?.p_eph_pub).toBe(b64(publicKey));
    const row = c.inserted.at(-1);
    const keys = await crypto.unwrapTeamKeys(
      secretOf(token),
      publicKey,
      new Uint8Array(Buffer.from(row?.wrapped_dek ?? "", "base64")),
      { scopeId: "i-4", memberUserId: `eph:${b64(publicKey)}`, keyEpoch: 0 },
    );
    expect([...keys.keys()]).toEqual([0]);
  });

  it("makes none without the team's current key", async () => {
    const c = makeClient();
    await expect(createTeamInvite(c, "no-key")).rejects.toThrow(
      /doesn't have the team's current key/,
    );
    expect(c.rpcCalls).toEqual([]);
  });

  it("first replaces a key from before keys had to be confirmed, once", async () => {
    const c = inviteClient("i-5", [
      { user_id: SELF, role: "admin" },
      { user_id: MEMBER, role: "editor" },
    ]);
    const old = crypto.generateDek();
    keystore.putWrappedScopeKey(
      "i-5",
      SELF,
      await crypto.wrapDekForMember(
        keystore.getAccountIdentity().publicKey,
        old,
      ),
      0,
      1,
    );
    await teamKeys.adoptExistingTeamKeys();
    expect(await membersWithoutKey(c, "i-5")).toEqual([]); // nothing to do yet

    expect((await createTeamInvite(c, "i-5")).replacedKey).toBe(true);
    const keys = await teamKeys.loadTeamKeys("i-5", SELF);
    expect(keys).toMatchObject({ sealingEpoch: 1, vouchingEpoch: 1 });
    expect(keys.trusted.get(0)).toEqual(old); // what was shared stays readable
    expect(await membersWithoutKey(c, "i-5")).toEqual([MEMBER]);
    expect((await createTeamInvite(c, "i-5")).replacedKey).toBe(false);
  });
});

describe("acceptTeamInvite", () => {
  const joined = (scopeId: string, extra: Record<string, unknown> = {}) => ({
    data: [
      {
        out_scope_id: scopeId,
        out_role: "editor",
        out_eph_pub: null,
        ...extra,
      },
    ],
  });
  /** Become someone else, on a device that knows nothing yet. */
  function freshAccount(userId: string) {
    currentUser = { user_id: userId };
    keystore.lock();
    db().exec(
      "DELETE FROM account_identity; DELETE FROM account_escrow; DELETE FROM scope_keys;" +
        " DELETE FROM kv_meta WHERE key LIKE 'sync.team%'",
    );
    keystore.setPassphrase("pw", { params: FAST });
  }

  /** The admin's team and invite, on a server that both sides use. */
  async function invited(scopeId: string, offline = false) {
    let ephPub: unknown = null;
    const server = fakeTeamServer({
      rpc(name, params) {
        if (name === "create_team") return { data: scopeId };
        if (name === "create_scope_invite") {
          ephPub = params.p_eph_pub;
          return { data: "cap123" };
        }
        if (name === "accept_scope_invite")
          return joined(scopeId, { out_eph_pub: ephPub });
        return null;
      },
      tables: {
        scope_members: () => ({
          data: [
            { user_id: SELF, role: "admin" },
            { user_id: MEMBER, role: "editor" },
          ],
        }),
      },
    });
    server.userId = SELF;
    await createTeam(server.client, "T");
    const { token } = await createTeamInvite(
      server.client,
      scopeId,
      "editor",
      undefined,
      { offline },
    );
    const dek = (await teamKeys.loadTeamKeys(scopeId, SELF)).trusted.get(0);
    server.rpcCalls.length = 0;
    return { server, token, dek };
  }

  it("proves our key with the token's secret, which it keeps to itself", async () => {
    const { server, token } = await invited("a-1");
    freshAccount(MEMBER);
    server.userId = MEMBER;
    expect(await acceptTeamInvite(server.client, token)).toEqual({
      scopeId: "a-1",
      role: "editor",
      keys: "waiting",
    });
    expect(server.rpcCalls[0]).toEqual({
      name: "accept_scope_invite",
      params: { p_token: "cap123" },
    });
    expect(publishIdentityPub).toHaveBeenCalledTimes(1);
    expect(pullOnce).toHaveBeenCalledTimes(1);
    const secret = secretOf(token);
    expect(server.proofs.at(-1)).toMatchObject({
      user_id: MEMBER,
      maker: `eph:${b64(crypto.identityPublicKey(secret))}`,
      public_key: b64(keystore.getAccountIdentity().publicKey),
    });
    const seen = JSON.stringify([server.rpcCalls, server.proofs]);
    expect(seen).not.toContain(token.split(".")[1]);
    expect(seen).not.toContain(b64(secret));
    expect(teamKeys.awaitsInviteKeys("a-1")).toBe(true);
  });

  it("offline: takes the keys, vouches for itself and uses the token up", async () => {
    const { server, token, dek } = await invited("a-2", true);
    freshAccount(MEMBER);
    server.userId = MEMBER;
    expect((await acceptTeamInvite(server.client, token)).keys).toBe("ready");
    const own = await teamKeys.loadTeamKeys("a-2", MEMBER);
    expect(own.trusted.get(0)).toEqual(dek);
    expect(teamKeys.confirmedTeammates("a-2")).toMatchObject([
      { userId: SELF }, // vouched for with the team's key
    ]);
    expect(server.proofs.map((p) => p.user_id)).toEqual([SELF, MEMBER]);
    expect(server.wraps.some((w) => w.member_user_id.startsWith("eph:"))).toBe(
      false,
    );
    // A second link has nothing to add.
    expect((await acceptTeamInvite(server.client, "cap9.x")).keys).toBe(
      "ready",
    );
  });

  it("joins with a link from an older version, but gets no keys by it", async () => {
    const c = makeClient({
      rpc: (name) => (name === "accept_scope_invite" ? joined("a-3") : null),
    });
    expect((await acceptTeamInvite(c, "tok-xyz")).keys).toBe("none");
    expect(c.proofs).toEqual([]);
  });

  it("handles a single-object (non-array) RPC result shape", async () => {
    const c = makeClient({
      rpc: (name) =>
        name === "accept_scope_invite" ? { data: joined("s-7").data[0] } : null,
    });
    expect(await acceptTeamInvite(c, "t")).toMatchObject({ scopeId: "s-7" });
  });

  it("throws on an RPC error (invalid/expired token)", async () => {
    const c = makeClient({
      rpc: (name) =>
        name === "accept_scope_invite"
          ? { data: null, error: { message: "invalid or expired invite" } }
          : null,
    });
    await expect(acceptTeamInvite(c, "bad")).rejects.toThrow(
      /accept_scope_invite: invalid or expired invite/,
    );
    expect(publishIdentityPub).not.toHaveBeenCalled();
  });

  it("throws on an empty result set (no row returned)", async () => {
    const c = makeClient({
      rpc: (name) =>
        name === "accept_scope_invite" ? { data: [], error: null } : null,
    });
    await expect(acceptTeamInvite(c, "t")).rejects.toThrow(
      /accept_scope_invite: empty result/,
    );
  });

  it("says so when the server has nothing for the token", async () => {
    const c = makeClient({
      rpc: (name) => (name === "accept_scope_invite" ? joined("s-9") : null),
    });
    const secret = Buffer.from(teammate.secretKey).toString("base64url");
    await expect(acceptTeamInvite(c, `cap123.${secret}`)).rejects.toThrow(
      /invite's key was not found/,
    );
  });
});

describe("discoverGitHubContributors", () => {
  it("makes a link for each selected person here, not on the server", async () => {
    const c = inviteClient("d-1");
    await createTeam(c, "T");
    const invoke = vi.fn().mockResolvedValue({
      data: {
        repos: ["a/x", "a/y"].map((repo) => ({
          repo,
          contributors: ["Ada", "bob"].map((login, i) => ({
            login,
            github_id: i,
            on_lore: true,
          })),
        })),
      },
      error: null,
    });
    Object.assign(c, { functions: { invoke } });
    const found = await discoverGitHubContributors(
      c,
      "gh-token",
      ["a/x"],
      { scopeId: "d-1", role: "viewer" },
      ["ada"],
    );
    expect(invoke).toHaveBeenCalledWith("github-discover", {
      body: { provider_token: "gh-token", repos: ["a/x"] },
    });
    expect(found?.invited).toEqual({
      scopeId: "d-1",
      role: "viewer",
      links: [{ login: "Ada", token: expect.stringMatching(/^cap123\../) }],
      overCap: 0,
    });
    expect(c.called("create_scope_invite")?.p_hint).toBe("Ada");
  });
});

describe("domain auto-join RPC wrappers (E-5-b)", () => {
  it("claimOrgDomain calls claim_org_domain with org/domain/role", async () => {
    const c = makeClient();
    await claimOrgDomain(c, "org-1", "Acme.dev", "manager");
    expect(c.rpcCalls[0]).toEqual({
      name: "claim_org_domain",
      params: { p_org: "org-1", p_domain: "Acme.dev", p_join_role: "manager" },
    });
  });

  it("claimOrgDomain defaults the role to member", async () => {
    const c = makeClient();
    await claimOrgDomain(c, "org-1", "acme.dev");
    expect(c.rpcCalls[0].params).toEqual({
      p_org: "org-1",
      p_domain: "acme.dev",
      p_join_role: "member",
    });
  });

  it("claimOrgDomain surfaces the RPC error", async () => {
    const c = makeClient({
      rpc: (n) =>
        n === "claim_org_domain"
          ? { data: null, error: { message: "freemail" } }
          : null,
    });
    await expect(claimOrgDomain(c, "o", "gmail.com")).rejects.toThrow(
      /claim_org_domain: freemail/,
    );
  });

  it("requestDomainJoin returns the request id", async () => {
    const c = makeClient({
      rpc: (n) =>
        n === "request_domain_join" ? { data: "req-1", error: null } : null,
    });
    expect(await requestDomainJoin(c, "org-1", "acme.dev")).toBe("req-1");
    expect(c.rpcCalls[0]).toEqual({
      name: "request_domain_join",
      params: { p_org: "org-1", p_domain: "acme.dev" },
    });
  });

  it("requestDomainJoin surfaces the RPC error", async () => {
    const c = makeClient({
      rpc: (n) =>
        n === "request_domain_join"
          ? { data: null, error: { message: "no matching claimed domain" } }
          : null,
    });
    await expect(requestDomainJoin(c, "o", "x.dev")).rejects.toThrow(
      /request_domain_join: no matching claimed domain/,
    );
  });

  it("approveDomainJoin calls approve_domain_join with the request id", async () => {
    const c = makeClient();
    await approveDomainJoin(c, "req-9");
    expect(c.rpcCalls[0]).toEqual({
      name: "approve_domain_join",
      params: { p_request_id: "req-9" },
    });
  });

  it("rejectDomainJoin calls reject_domain_join with the request id", async () => {
    const c = makeClient();
    await rejectDomainJoin(c, "req-9");
    expect(c.rpcCalls[0]).toEqual({
      name: "reject_domain_join",
      params: { p_request_id: "req-9" },
    });
  });
});

describe("distinctContributors (E-5-d-2)", () => {
  const repo = (name: string, cols: Array<[string, boolean]>) => ({
    repo: name,
    contributors: cols.map(([login, onLore]) => ({
      login,
      githubId: login.length,
      onLore,
    })),
  });

  it("dedupes a person appearing on multiple repos by login", () => {
    const out = distinctContributors([
      repo("o/a", [
        ["alice", true],
        ["bob", false],
      ]),
      repo("o/b", [
        ["bob", false],
        ["carol", false],
      ]),
    ]);
    expect(out.map((c) => c.login)).toEqual(["alice", "bob", "carol"]);
  });

  it("keeps the FIRST occurrence's data on a login collision (stable dedupe)", () => {
    const out = distinctContributors([
      repo("o/a", [["bob", true]]),
      repo("o/b", [["bob", false]]),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].onLore).toBe(true); // first-seen wins
  });

  it("sorts by login for stable output", () => {
    const out = distinctContributors([
      repo("o/a", [
        ["zed", false],
        ["amy", false],
      ]),
    ]);
    expect(out.map((c) => c.login)).toEqual(["amy", "zed"]);
  });

  it("returns [] for no repos / no contributors", () => {
    expect(distinctContributors([])).toEqual([]);
    expect(distinctContributors([repo("o/empty", [])])).toEqual([]);
  });
});
