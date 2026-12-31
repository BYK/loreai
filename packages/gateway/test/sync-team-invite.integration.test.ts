/**
 * END-TO-END integration for invite links (E-5-c, #827) against a REAL Postgres + PostgREST: an admin
 * mints a token (create_scope_invite), an invitee redeems it (accept_scope_invite) to self-join, and
 * the secret in the token proves to each of them who the other is, so that the team's keys reach the
 * new member. The server can neither read those keys nor supply its own.
 *
 * Gated behind LORE_INTEGRATION=1 (needs Docker). Run:
 *   LORE_INTEGRATION=1 pnpm exec vitest run packages/gateway/test/sync-team-invite.integration.test.ts
 */
import { execFileSync } from "node:child_process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { loopbackRequest } from "./helpers/loopback-request";
import { crypto, db, keystore, setKV, syncData, teamKeys } from "@loreai/core";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  publishIdentityPub,
  pullOnce,
  reconcileScopeWraps,
  refreshRegistryMirror,
} from "../src/sync";
import {
  acceptTeamInvite,
  addTeamMember,
  createTeam,
  createTeamInvite,
  removeTeamMember,
  replaceTeamKey,
} from "../src/team";
import { type PgHarness, startPgHarness } from "./helpers/pg-harness";

let mockUid = "";
vi.mock("../src/supabase", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/supabase")>()),
  getCurrentUser: () => Promise.resolve(mockUid ? { user_id: mockUid } : null),
}));

function dockerReady(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

const RUN = process.env.LORE_INTEGRATION === "1";
const SKIP = !RUN
  ? "LORE_INTEGRATION!=1"
  : !dockerReady()
    ? "docker unavailable"
    : false;

const FAST = { t: 1, m: 256, p: 1 } as const;
let h: PgHarness;
let admin: string; // A — team creator/admin
let invitee: string; // B — the invited member

function clientFor(uid: string): SupabaseClient {
  const jwt = h.userJwt(uid);
  const rewriteFetch = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return loopbackRequest(url.replace("/rest/v1", ""), init);
  };
  return createClient(h.restUrl as string, jwt, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: { Authorization: `Bearer ${jwt}` },
      fetch: rewriteFetch as unknown as typeof fetch,
    },
  });
}

function wipeLocalIdentity(): void {
  keystore.lock();
  db().exec(
    "DELETE FROM account_identity; DELETE FROM account_escrow; DELETE FROM scope_keys;" +
      " DELETE FROM knowledge; DELETE FROM knowledge_meta; DELETE FROM knowledge_meta_crdt;" +
      " DELETE FROM entity_aliases; DELETE FROM entity_relations; DELETE FROM entities;" +
      " DELETE FROM projects; DELETE FROM scope_members; DELETE FROM scopes;" +
      " DELETE FROM sync_outbox; DELETE FROM sync_state; DELETE FROM temp._sync_applying;" +
      " DELETE FROM kv_meta WHERE key LIKE 'sync.%'",
  );
  for (const m of syncData.syncedTables("basic"))
    setKV(`sync.push.${m.table}`, "0");
}

/** Set A up as a fresh admin device with a team scope; returns the scope id. */
async function freshAdminTeam(name: string): Promise<string> {
  wipeLocalIdentity();
  mockUid = admin;
  keystore.setPassphrase("admin pass", { params: FAST });
  syncData.enableSync("basic");
  return createTeam(clientFor(admin), name);
}

/**
 * B publishes its identity public key to the remote directory (as `lore team accept` would). Runs
 * as a self-contained "B device" flow, then leaves local state wiped so the caller can set up A
 * fresh — B's key persists on the REMOTE (identity_pub), which is where the admin reads it from.
 */
async function publishAsInvitee(): Promise<void> {
  wipeLocalIdentity();
  mockUid = invitee;
  keystore.setPassphrase("member pass", { params: FAST });
  await publishIdentityPub(clientFor(invitee));
}

/** The key this device would seal team content with, or undefined. */
async function sealingKey(
  scopeId: string,
  userId: string,
): Promise<string | undefined> {
  const keys = await teamKeys.loadTeamKeys(scopeId, userId);
  const dek = keys.trusted.get(keys.sealingEpoch ?? -1);
  return dek && Buffer.from(dek).toString("hex");
}

/** The part of an invite token that the server knows. */
const capabilityOf = (token: string): string => token.split(".")[0];

/** Direct DB read (superuser) of a member's role in a scope, or undefined if absent. */
async function remoteRole(
  scopeId: string,
  userId: string,
): Promise<string | undefined> {
  return h.client
    .query(
      "select role from public.scope_members where scope_id=$1 and user_id=$2",
      [scopeId, userId],
    )
    .then((r) => (r.rows[0]?.role as string) ?? undefined);
}

beforeAll(async () => {
  if (SKIP) return;
  h = await startPgHarness({ postgrest: true });
  admin = await h.createUser("invite-admin@test.dev");
  invitee = await h.createUser("invite-member@test.dev");
}, 240_000);

afterAll(async () => {
  if (h) await h.stop();
});

beforeEach(() => {
  if (SKIP) return;
  wipeLocalIdentity();
});

describe.skipIf(SKIP)("lore team — invite link (E-5-c)", () => {
  it("invite → accept: invitee self-joins with the invite role; token is single-use", async () => {
    const scope = await freshAdminTeam("Invited Team");
    const { token } = await createTeamInvite(clientFor(admin), scope, "editor");
    expect(token).toMatch(/^[0-9a-f]{64}\.[A-Za-z0-9_-]{43}$/); // capability.secret

    mockUid = invitee;
    const res = await acceptTeamInvite(clientFor(invitee), token);
    expect(res.scopeId).toBe(scope);
    expect(res.role).toBe("editor");
    expect(await remoteRole(scope, invitee)).toBe("editor");
    // Single-use: the token row is consumed.
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.pending_invites where token=$1",
          [capabilityOf(token)],
        )
        .then((r) => r.rows[0].n),
    ).toBe(0);
    // A second redemption fails identically to an unknown token (no oracle).
    await expect(acceptTeamInvite(clientFor(invitee), token)).rejects.toThrow(
      /invalid or expired invite/,
    );
  });

  it("only a scope admin may mint an invite (42501)", async () => {
    // B publishes its key FIRST (its own device), then A (fresh) creates the team and adds B.
    await publishAsInvitee();
    const scope = await freshAdminTeam("Admin-Only");
    await addTeamMember(clientFor(admin), scope, invitee, "editor");

    mockUid = invitee;
    const { error } = await clientFor(invitee).rpc("create_scope_invite", {
      p_scope: scope,
      p_role: "viewer",
    });
    expect(error?.code).toBe("42501");
  });

  it("an invite cannot grant admin (role ceiling, 22023)", async () => {
    const scope = await freshAdminTeam("Ceiling");
    // The typed client API only allows editor|viewer; call the RPC directly to prove the server
    // rejects an admin invite even if a client bypasses the type.
    const { error } = await clientFor(admin).rpc("create_scope_invite", {
      p_scope: scope,
      p_role: "admin",
    });
    expect(error?.message).toMatch(/editor or viewer/);
  });

  it("an invite cannot be minted for a PERSONAL scope (isolation, 22023)", async () => {
    // A's personal scope (kind='personal'): even though A is its admin, invites are team-only —
    // a personal scope is single-user, so a second member would break its isolation.
    wipeLocalIdentity();
    mockUid = admin;
    keystore.setPassphrase("admin pass", { params: FAST });
    syncData.enableSync("basic");
    const personalScope = await h.client
      .query(
        "select id from public.scopes where kind='personal' and id in (select scope_id from public.scope_members where user_id=$1)",
        [admin],
      )
      .then((r) => r.rows[0]?.id as string | undefined);
    expect(personalScope).toBeDefined();
    const { error } = await clientFor(admin).rpc("create_scope_invite", {
      p_scope: personalScope,
      p_role: "editor",
    });
    expect(error?.message).toMatch(/only for team scopes/);
  });

  it("an expired invite cannot be accepted (adversarial: expiry present before accept)", async () => {
    const scope = await freshAdminTeam("Expired");
    const { token } = await createTeamInvite(clientFor(admin), scope, "editor");
    // Force the row to be already expired BEFORE the invitee accepts.
    await h.client.query(
      "update public.pending_invites set expires_at = now() - interval '1 minute' where token=$1",
      [capabilityOf(token)],
    );
    mockUid = invitee;
    await expect(acceptTeamInvite(clientFor(invitee), token)).rejects.toThrow(
      /invalid or expired invite/,
    );
    expect(await remoteRole(scope, invitee)).toBeUndefined();
  });

  it("a never-existed token fails with the SAME error as expired (no oracle)", async () => {
    mockUid = invitee;
    await expect(
      acceptTeamInvite(clientFor(invitee), "deadbeef".repeat(8)),
    ).rejects.toThrow(/invalid or expired invite/);
  });

  it("accepting an invite never downgrades an existing higher role (additive)", async () => {
    // B publishes first, then A creates the team and makes B an ADMIN directly.
    await publishAsInvitee();
    const scope = await freshAdminTeam("Additive");
    await addTeamMember(clientFor(admin), scope, invitee, "admin");
    const { token } = await createTeamInvite(clientFor(admin), scope, "viewer");

    mockUid = invitee;
    await acceptTeamInvite(clientFor(invitee), token);
    // B stays admin — the editor/viewer invite did NOT downgrade them.
    expect(await remoteRole(scope, invitee)).toBe("admin");
  });

  it("accept also grants org membership so the invitee sees the org", async () => {
    const scope = await freshAdminTeam("Org-Vis");
    const orgId = await h.client
      .query("select org_id from public.scopes where id=$1", [scope])
      .then((r) => r.rows[0].org_id as string);
    const { token } = await createTeamInvite(clientFor(admin), scope, "editor");
    mockUid = invitee;
    await acceptTeamInvite(clientFor(invitee), token);
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.org_members where org_id=$1 and user_id=$2",
          [orgId, invitee],
        )
        .then((r) => r.rows[0].n),
    ).toBe(1);
  });

  it("a token for scope A does not join scope B (cross-scope isolation)", async () => {
    const scopeA = await freshAdminTeam("Team A");
    const scopeB = await createTeam(clientFor(admin), "Team B");
    const { token: tokenA } = await createTeamInvite(
      clientFor(admin),
      scopeA,
      "editor",
    );
    mockUid = invitee;
    const res = await acceptTeamInvite(clientFor(invitee), tokenA);
    expect(res.scopeId).toBe(scopeA);
    expect(await remoteRole(scopeA, invitee)).toBe("editor");
    expect(await remoteRole(scopeB, invitee)).toBeUndefined();
  });

  it("pending_invites is RPC-only: an authenticated client cannot read/write it directly", async () => {
    const scope = await freshAdminTeam("Deny-All");
    const { token } = await createTeamInvite(clientFor(admin), scope, "editor");
    const aClient = clientFor(admin);
    // Direct SELECT/INSERT/DELETE all denied by RLS (no policy → deny-all for authenticated).
    const sel = await aClient.from("pending_invites").select("token");
    expect(sel.data ?? []).toHaveLength(0); // RLS filters everything out
    const ins = await aClient
      .from("pending_invites")
      .insert({ token: "x".repeat(20), scope_id: scope, role: "editor" });
    expect(ins.error).toBeTruthy();
    const del = await aClient
      .from("pending_invites")
      .delete()
      .eq("token", capabilityOf(token));
    expect(del.error ?? del.data).toBeTruthy(); // rejected or a no-op (RLS filters the row)
    // The token still works via the RPC — the RPC is the ONLY path.
    mockUid = invitee;
    const res = await acceptTeamInvite(clientFor(invitee), token);
    expect(res.scopeId).toBe(scope);
  });

  it("send-invite-email authorization signals: only the admin who CREATED the token can email it (E-5-e)", async () => {
    // The send-invite-email Edge Function authorizes on the invite TOKEN, not client input: it
    // requires (a) scope_role(scope)='admin' for the caller AND (b) invited_by = caller. This proves
    // both DB-level signals it reads, so it can never be used as an open email-spam relay. (The Deno
    // function itself isn't run here — the harness has no Deno runtime — but its exact authz reads are.)
    const scope = await freshAdminTeam("Email-Authz");
    await createTeamInvite(clientFor(admin), scope, "editor");
    // The invite row, read as the service does (superuser stands in for the service-role read).
    const row = await h.client
      .query(
        "select scope_id, invited_by from public.pending_invites where scope_id=$1",
        [scope],
      )
      .then((r) => r.rows[0] as { scope_id: string; invited_by: string });
    expect(row.invited_by).toBe(admin); // creator is the admin

    // Signal (a): scope_role resolves 'admin' for the creator, and NOT for a non-member.
    const adminRole = await clientFor(admin)
      .rpc("scope_role", { p_scope: scope })
      .then((r) => r.data);
    expect(adminRole).toBe("admin");
    const outsiderRole = await clientFor(invitee)
      .rpc("scope_role", { p_scope: scope })
      .then((r) => r.data);
    expect(outsiderRole == null || outsiderRole !== "admin").toBe(true);

    // Signal (b): invited_by binds the token to its creator — a different user fails the creator gate.
    expect(row.invited_by === invitee).toBe(false);
  });

  it("admin's sync wraps the keys to a confirmed member (reconcileScopeWraps)", async () => {
    // B publishes its identity key to the remote directory (its own device), then local is wiped.
    await publishAsInvitee();

    // A (fresh) creates a team, and B is added as a member WITHOUT a wrap yet — simulate the
    // post-accept state (member row present, no scope_keys wrap) by adding B via the RPC directly.
    const scope = await freshAdminTeam("Auto-Wrap");
    const aClient = clientFor(admin);
    // Add B through the membership RPC (no client-side wrap) to model "joined, not yet keyed".
    const { error: addErr } = await aClient.rpc("add_scope_member", {
      p_scope: scope,
      p_user: invitee,
      p_role: "editor",
    });
    expect(addErr).toBeNull();
    // Refresh the registry mirror so B's scope_members row is in A's local mirror (A never wiped →
    // still holds DEK@0). Registry tables are snapshot-replaced by refreshRegistryMirror, not
    // keyset-pulled by pullOnce (#1294).
    await pullOnce(aClient);
    await refreshRegistryMirror(aClient);

    // B is a member with a published key, but A hasn't confirmed it.
    expect((await reconcileScopeWraps(aClient)).wrapped).toBe(0);
    const pub = await h.client
      .query("select public_key k from public.identity_pub where user_id=$1", [
        invitee,
      ])
      .then((r) => r.rows[0].k as string);
    teamKeys.confirmKey(scope, invitee, Buffer.from(pub, "base64"));
    const { wrapped } = await reconcileScopeWraps(aClient);
    expect(wrapped).toBe(1);
    // Remote now holds a wrap for B at A's epoch (0), under the TEAM scope.
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.scope_keys where scope_id=$1 and member_user_id=$2",
          [scope, invitee],
        )
        .then((r) => r.rows[0].n),
    ).toBe(1);
    // Idempotent: a second reconcile wraps nobody new.
    expect((await reconcileScopeWraps(aClient)).wrapped).toBe(0);
  });

  it("a wrap CANNOT be written for a non-member — closes the removed-member re-wrap gap (F-1, 0043)", async () => {
    // A creates a team; B is NOT a member of it. A (admin) tries to write a DEK wrap targeting B.
    // The scope_keys_insert policy now requires the TARGET be a current member → RLS rejects it.
    // This is the server-side backstop for reconcileScopeWraps re-wrapping a member who was removed
    // on one admin's device but still lingers in a second admin's stale local scope_members mirror.
    const scope = await freshAdminTeam("No-Rewrap");
    const aClient = clientFor(admin);
    const ins = await aClient.from("scope_keys").insert({
      scope_id: scope,
      member_user_id: invitee, // NOT a member of this scope
      wrapped_dek: Buffer.from(new Uint8Array(48)).toString("base64"),
      key_epoch: 0,
    });
    expect(ins.error).toBeTruthy(); // RLS WITH CHECK (scope_has_member) rejects it
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.scope_keys where scope_id=$1 and member_user_id=$2",
          [scope, invitee],
        )
        .then((r) => r.rows[0].n),
    ).toBe(0);
    // Sanity: the SAME insert for a real member (A itself) is allowed — the guard is target-scoped,
    // not a blanket block.
    const selfIns = await aClient.from("scope_keys").insert({
      scope_id: scope,
      member_user_id: admin,
      wrapped_dek: Buffer.from(new Uint8Array(48)).toString("base64"),
      key_epoch: 5, // a distinct epoch so it doesn't collide with A's real epoch-0 wrap
    });
    expect(selfIns.error).toBeNull();
  });

  it("revokes the scope's outstanding invite tokens on member removal (F-2, #1345)", async () => {
    // A removed member (or anyone holding a live/leaked token) must not be able to re-join via a
    // still-valid invite. Atomic member removal wipes ALL of the scope's pending_invites.
    const scope = await freshAdminTeam("Revoke-On-Remove");
    await addTeamMember(clientFor(admin), scope, invitee, "editor");
    // An admin mints an outstanding invite (for some future member) that is still live.
    const { token } = await createTeamInvite(clientFor(admin), scope, "editor");
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.pending_invites where scope_id=$1",
          [scope],
        )
        .then((r) => r.rows[0].n),
    ).toBe(1);
    // Admin removes the member → the removal revokes ALL of the scope's outstanding tokens.
    const { error: rmErr } = await clientFor(admin).rpc(
      "remove_scope_member_rotating",
      {
        p_scope: scope,
        p_user: invitee,
        p_expected_epoch: 0,
        p_expected_role: "editor",
        p_wraps: [],
      },
    );
    expect(rmErr).toBeNull();
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.pending_invites where scope_id=$1",
          [scope],
        )
        .then((r) => r.rows[0].n),
    ).toBe(0);
    // The revoked token can no longer be redeemed (fails identically to an unknown/expired one).
    mockUid = invitee;
    await expect(acceptTeamInvite(clientFor(invitee), token)).rejects.toThrow(
      /invalid or expired invite/,
    );
    // And the invitee is NOT a member of the scope (the removal + revoke held).
    expect(await remoteRole(scope, invitee)).toBeUndefined();
  });
});

describe.skipIf(SKIP)("lore team — offline invite (E-5-c-2)", () => {
  // Highest-scope epoch that exists on the remote for a scope (across all members).
  async function remoteMaxEpoch(scopeId: string): Promise<number> {
    return h.client
      .query(
        "select coalesce(max(key_epoch),-1)::int e from public.scope_keys where scope_id=$1",
        [scopeId],
      )
      .then((r) => r.rows[0].e as number);
  }
  async function remoteEphRows(scopeId: string): Promise<number> {
    return h.client
      .query(
        "select count(*)::int n from public.scope_keys where scope_id=$1 and member_user_id like 'eph:%'",
        [scopeId],
      )
      .then((r) => r.rows[0].n);
  }

  it("offline invite → fresh device adopts the DEK and retires the ephemeral wrap", async () => {
    // A creates a team (DEK@0) and mints an OFFLINE invite: an eph wrap of the DEK is pushed and the
    // token carries the ephemeral secret. Capture A's real DEK@0 to compare after B adopts.
    const scope = await freshAdminTeam("Offline");
    const aDek = await sealingKey(scope, admin);
    const { token } = await createTeamInvite(
      clientFor(admin),
      scope,
      "editor",
      undefined,
      {
        offline: true,
      },
    );
    expect(token).toMatch(/^[0-9a-f]{64}\.[A-Za-z0-9_-]+$/); // capability.ephSecret
    expect(await remoteEphRows(scope)).toBe(1); // eph wrap landed on the remote

    // B, a FRESH device (no prior wrap, admin never comes back online), accepts.
    mockUid = invitee;
    keystore.setPassphrase("member pass", { params: FAST });
    const res = await acceptTeamInvite(clientFor(invitee), token);
    expect(res).toEqual({ scopeId: scope, role: "editor", keys: "ready" });

    // B now holds the SAME DEK A minted — proving the ephemeral unwrap delivered the real key
    // (not a divergent fresh mint), re-wrapped to B's own identity at epoch 0.
    expect(aDek).toBeDefined();
    expect(await sealingKey(scope, invitee)).toBe(aDek);
    // B has them wrapped to its own identity, here and on the server for its other devices.
    expect(
      db()
        .query(
          "SELECT count(*) AS n FROM scope_keys WHERE scope_id = ? AND member_user_id = ?",
        )
        .get(scope, invitee) as { n: number },
    ).toEqual({ n: 1 });

    // The spent ephemeral wrap is RETIRED: gone from both the remote and B's local store, so the
    // token's ephemeral secret can never unwrap it again.
    expect(await remoteEphRows(scope)).toBe(0);
    expect(
      db()
        .query(
          "SELECT count(*) AS n FROM scope_keys WHERE scope_id = ? AND member_user_id LIKE 'eph:%'",
        )
        .get(scope) as { n: number },
    ).toEqual({ n: 0 });
  });

  it("retire_ephemeral_invite is member-callable but only deletes eph rows, never a real wrap", async () => {
    // A member may retire a spent eph capability wrap (self-service), but the RPC is scoped to
    // 'eph:%' rows — a member can NEVER delete another member's real DEK wrap through it.
    const scope = await freshAdminTeam("Retire-Scope");
    await addTeamMember(clientFor(admin), scope, invitee); // B is a real member with a wrap
    // B (a plain member) retiring a non-existent eph pub deletes nothing and leaves real wraps intact.
    const { error } = await clientFor(invitee).rpc("retire_ephemeral_invite", {
      p_scope: scope,
      p_eph_pub: "no-such-eph",
    });
    expect(error).toBeNull();
    expect(await remoteMaxEpoch(scope)).toBe(0); // real wraps untouched (still present @0)
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.scope_keys where scope_id=$1 and member_user_id=$2",
          [scope, admin],
        )
        .then((r) => r.rows[0].n),
    ).toBe(1); // A's real wrap still there
    // Passing a REAL member's uuid as p_eph_pub retires only `eph:<uuid>` — the bare `<uuid>` real
    // wrap is never touched (the RPC concatenates the 'eph:' prefix, so it can't address a real row).
    await clientFor(invitee).rpc("retire_ephemeral_invite", {
      p_scope: scope,
      p_eph_pub: admin,
    });
    expect(
      await h.client
        .query(
          "select count(*)::int n from public.scope_keys where scope_id=$1 and member_user_id=$2",
          [scope, admin],
        )
        .then((r) => r.rows[0].n),
    ).toBe(1); // A's real wrap STILL there — only eph:<admin> would have been eligible
  });

  it("a normal token's secret opens nothing that the server stores", async () => {
    const scope = await freshAdminTeam("Cap-Only");
    const { token } = await createTeamInvite(clientFor(admin), scope, "editor");
    const secretKey = new Uint8Array(
      Buffer.from(token.split(".")[1], "base64url"),
    );
    const invite = {
      secretKey,
      publicKey: crypto.identityPublicKey(secretKey),
    };
    const { rows } = await h.client.query(
      "select member_user_id m, wrapped_dek w from public.scope_keys where scope_id=$1 and member_user_id like 'eph:%'",
      [scope],
    );
    expect(rows.map((r) => r.m)).toEqual([teamKeys.inviteMemberId(invite)]);
    const wrapped = new Uint8Array(Buffer.from(rows[0].w, "base64"));
    await expect(crypto.unwrapDek(secretKey, wrapped)).rejects.toThrow();
    await expect(
      crypto.unwrapTeamKeys(secretKey, invite.publicKey, wrapped, {
        scopeId: scope,
        memberUserId: rows[0].m,
        keyEpoch: 0,
      }),
    ).rejects.toThrow();
  });
});

describe.skipIf(SKIP)("lore team — keys against a server that lies", () => {
  /** The tables that make up a device as far as keys go. */
  const DEVICE = [
    "account_identity",
    "account_escrow",
    "scope_keys",
    "scope_members",
    "scopes",
  ];
  type Rows = Record<string, unknown>[];
  type Device = { uid: string; tables: Record<string, Rows>; kv: Rows };
  let current: Device;

  function save(): void {
    for (const table of DEVICE)
      current.tables[table] = db().query(`SELECT * FROM ${table}`).all();
    current.kv = db()
      .query("SELECT * FROM kv_meta WHERE key LIKE 'sync.%'")
      .all();
  }

  /** Put one device away and pick up another. */
  function use(device: Device): SupabaseClient {
    if (current) save();
    wipeLocalIdentity();
    const insert = (table: string, rows: Rows) => {
      for (const row of rows)
        db()
          .query(
            `INSERT OR REPLACE INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(
              row,
            )
              .map(() => "?")
              .join(", ")})`,
          )
          .run(...(Object.values(row) as never[]));
    };
    for (const table of DEVICE) insert(table, device.tables[table] ?? []);
    insert("kv_meta", device.kv);
    keystore.lock();
    current = device;
    mockUid = device.uid;
    return clientFor(device.uid);
  }

  async function newDevice(uid: string): Promise<Device> {
    const device: Device = { uid, tables: {}, kv: [] };
    const client = use(device);
    keystore.setPassphrase("pass", { params: FAST });
    syncData.enableSync("basic");
    await publishIdentityPub(client);
    return device;
  }

  async function sync(client: SupabaseClient): Promise<void> {
    await pullOnce(client);
    await refreshRegistryMirror(client);
    await reconcileScopeWraps(client);
  }

  const rowsFor = (scope: string, userId: string) =>
    h.client
      .query(
        "select key_epoch e, wrapped_dek w from public.scope_keys where scope_id=$1 and member_user_id=$2 order by key_epoch",
        [scope, userId],
      )
      .then((r) => r.rows as { e: number; w: string }[]);

  const proofs = (scope: string) =>
    h.client
      .query(
        "select user_id u, maker m, key_epoch e, public_key k from public.team_member_proofs where scope_id=$1",
        [scope],
      )
      .then((r) => r.rows as { u: string; m: string; e: number; k: string }[]);

  /** Same person, another device: it knows the passphrase, and nothing about teams. */
  function secondDevice(first: Device): SupabaseClient {
    if (current === first) save();
    const client = use({
      uid: first.uid,
      tables: {
        account_identity: first.tables.account_identity,
        account_escrow: first.tables.account_escrow,
      },
      kv: [],
    });
    syncData.enableSync("basic");
    return client;
  }

  /** The server lies about whose key is whose. */
  async function swapPublicKey(userId: string): Promise<string> {
    const evil = Buffer.from(
      crypto.generateIdentityKeypair().publicKey,
    ).toString("base64");
    await h.client.query(
      "insert into public.identity_pub (user_id, public_key) values ($1,$2) on conflict (user_id) do update set public_key=excluded.public_key",
      [userId, evil],
    );
    return evil;
  }

  let a: Device;
  let b: Device;
  let c: Device;
  let scope: string;
  let third: string;

  beforeEach(async () => {
    current = { uid: "", tables: {}, kv: [] };
    third ??= await h.createUser("invite-third@test.dev");
    b = await newDevice(invitee);
    c = await newDevice(third);
    a = await newDevice(admin);
    scope = await createTeam(clientFor(admin), "Keys");
  });

  /** From A (or whoever `by` is) to `to`. Returns what accepting said. */
  async function invite(to: Device, by = a) {
    const { token } = await createTeamInvite(use(by), scope);
    return acceptTeamInvite(use(to), token);
  }

  it("the invitee gets the team's key with the admin's next sync", async () => {
    expect((await invite(b)).keys).toBe("waiting");
    expect(await sealingKey(scope, invitee)).toBeUndefined();
    expect((await rowsFor(scope, invitee)).map((r) => r.w)).toEqual(["AA=="]);

    await sync(use(a));
    const key = await sealingKey(scope, admin);
    expect(key).toBeDefined();
    await sync(use(b));
    expect(await sealingKey(scope, invitee)).toBe(key);
    expect(teamKeys.confirmedTeammates(scope).map((t) => t.userId)).toEqual([
      admin,
    ]);
    // The link is used up: nothing that belongs to it is left.
    expect(
      await h.client
        .query(
          "select 1 from public.scope_keys where scope_id=$1 and member_user_id like 'eph:%'",
          [scope],
        )
        .then((r) => r.rowCount),
    ).toBe(0);
    expect((await proofs(scope)).map((p) => `${p.u} ${p.m}`).sort()).toEqual(
      [`${admin} team`, `${invitee} team`].sort(),
    );
  });

  it("each other device of both has the keys and knows the same people", async () => {
    await invite(b);
    await sync(use(a));
    await sync(use(b));
    save();
    const key = await sealingKey(scope, invitee);
    for (const [first, other] of [
      [a, invitee],
      [b, admin],
    ] as const) {
      await sync(secondDevice(first));
      expect(await sealingKey(scope, first.uid)).toBe(key);
      expect(teamKeys.confirmedTeammates(scope).map((t) => t.userId)).toEqual([
        other,
      ]);
    }
  });

  it("a second admin takes people in too, and everyone learns of them", async () => {
    await invite(b);
    await sync(use(a));
    await sync(use(b));
    await h.client.query(
      "update public.scope_members set role='admin' where scope_id=$1 and user_id=$2",
      [scope, invitee],
    );
    await sync(use(b));
    // B invites C, and A happens to sync first: any admin's device can do it.
    await invite(c, b);
    await sync(use(a));
    await sync(use(c));
    const key = await sealingKey(scope, third);
    expect(key).toBeDefined();
    expect(
      teamKeys
        .confirmedTeammates(scope)
        .map((t) => t.userId)
        .sort(),
    ).toEqual([admin, invitee].sort());

    // Now B changes the key. A and C never dealt with B, but accept it.
    const forB = use(b);
    await sync(forB);
    expect((await replaceTeamKey(forB, scope)).recipients.sort()).toEqual(
      [admin, third].sort(),
    );
    const changed = await sealingKey(scope, invitee);
    expect(changed).not.toBe(key);
    for (const device of [a, c]) {
      await sync(use(device));
      expect(await sealingKey(scope, device.uid)).toBe(changed);
    }
  });

  it("a swapped public key changes nothing for an invitee", async () => {
    await swapPublicKey(invitee);
    await swapPublicKey(admin);
    await invite(b);
    await sync(use(a));
    await sync(use(b));
    expect(await sealingKey(scope, invitee)).toBeDefined();
    const mine = keystore.getAccountIdentity().publicKey;
    use(a);
    expect(
      teamKeys.confirmedTeammates(scope).map((t) => [...t.publicKey]),
    ).toEqual([[...mine]]);
  });

  it("a server that puts its own key in the invitee's answer gets nothing", async () => {
    await invite(b);
    const evil = await swapPublicKey(invitee);
    await h.client.query(
      "update public.team_member_proofs set public_key=$3 where scope_id=$1 and user_id=$2",
      [scope, invitee, evil],
    );
    await sync(use(a));
    expect((await rowsFor(scope, invitee)).map((r) => r.w)).toEqual(["AA=="]);
    expect(teamKeys.confirmedTeammates(scope)).toEqual([]);
  });

  it("a server that uses the link's answer for someone else gets nothing", async () => {
    await invite(b);
    await h.client.query(
      "insert into public.scope_members (scope_id, user_id, role) values ($1,$2,'admin')",
      [scope, third],
    );
    await h.client.query(
      "insert into public.team_member_proofs (scope_id, key_epoch, user_id, maker, public_key, proof) select scope_id, key_epoch, $2, maker, public_key, proof from public.team_member_proofs where scope_id=$1 and user_id=$3",
      [scope, third, invitee],
    );
    await sync(use(a));
    expect(await rowsFor(scope, third)).toEqual([]);
    expect((await rowsFor(scope, invitee)).map((r) => r.w)).not.toEqual([
      "AA==",
    ]); // the real one still works
  });

  it("an invitee doesn't take a key from the server", async () => {
    await invite(b);
    const mine = keystore.getAccountIdentity().publicKey;
    const evil = crypto.generateIdentityKeypair();
    const dek = crypto.generateDek();
    const planted = [
      await crypto.wrapDekForMember(mine, dek),
      await crypto.wrapTeamKeys(evil, mine, new Map([[0, dek]]), {
        scopeId: scope,
        memberUserId: invitee,
        keyEpoch: 0,
      }),
    ];
    for (const wrap of planted) {
      await h.client.query(
        "delete from public.scope_keys where scope_id=$1 and member_user_id=$2",
        [scope, invitee],
      );
      await h.client.query(
        "insert into public.scope_keys (scope_id, author_id, member_user_id, wrapped_dek, key_epoch) values ($1,$2::uuid,$2::text,$3,0)",
        [scope, invitee, Buffer.from(wrap).toString("base64")],
      );
      await sync(use(b));
      expect(await sealingKey(scope, invitee)).toBeUndefined();
    }
  });

  it("a made-up member and a planted key are ignored, and sealing stops", async () => {
    await invite(b);
    const forA = use(a);
    await sync(forA);
    const evil = await swapPublicKey(third);
    await h.client.query(
      "insert into public.scope_members (scope_id, user_id, role) values ($1,$2,'admin')",
      [scope, third],
    );
    await h.client.query(
      "insert into public.team_member_proofs (scope_id, key_epoch, user_id, maker, public_key, proof) values ($1,0,$2,'team',$3,$4)",
      [scope, third, evil, Buffer.alloc(32).toString("base64")],
    );
    await sync(forA);
    expect(await rowsFor(scope, third)).toEqual([]);
    await h.client.query(
      "insert into public.scope_keys (scope_id, author_id, member_user_id, wrapped_dek, key_epoch) values ($1,$2::uuid,$2::text,$3,1)",
      [
        scope,
        admin,
        Buffer.from(
          await crypto.wrapDekForMember(
            keystore.getAccountIdentity().publicKey,
            crypto.generateDek(),
          ),
        ).toString("base64"),
      ],
    );
    await sync(forA);
    expect(await sealingKey(scope, admin)).toBeUndefined();
    await expect(createTeamInvite(forA, scope)).rejects.toThrow(
      /doesn't have the team's current key/,
    );

    // The way out for an admin: a new key, for confirmed teammates only.
    await h.client.query("update public.scopes set key_epoch=1 where id=$1", [
      scope,
    ]);
    const { recipients, withoutKey } = await replaceTeamKey(forA, scope);
    expect(recipients).toEqual([invitee]);
    expect(withoutKey).toEqual([third]);
    expect(await sealingKey(scope, admin)).toBeDefined();
    await sync(use(b));
    expect(await sealingKey(scope, invitee)).toBeDefined();
  });

  it("removal keeps people without a link out until they use one, then gives all earlier keys", async () => {
    let forA = use(a);
    await h.client.query(
      "insert into public.scope_members (scope_id, user_id, role) values ($1,$2,'viewer'), ($1,$3,'editor')",
      [scope, third, invitee],
    );
    const removed = await removeTeamMember(forA, scope, third);
    expect(removed).toMatchObject({ newEpoch: 1, skipped: [invitee] });
    expect((await rowsFor(scope, invitee)).map((r) => r.w)).toEqual(["AA=="]);

    const forB = use(b);
    await sync(forB);
    expect(await sealingKey(scope, invitee)).toBeUndefined();

    // Already a member: the link brings the keys.
    expect(await invite(b)).toMatchObject({ role: "editor", keys: "waiting" });
    forA = use(a);
    await sync(forA);
    await sync(use(b));
    const keys = await teamKeys.loadTeamKeys(scope, invitee);
    expect(keys.sealingEpoch).toBe(1);
    expect([...keys.trusted.keys()].sort((x, y) => x - y)).toEqual([0, 1]);
  });

  it("a new key voids the links that are out", async () => {
    const { token } = await createTeamInvite(use(a), scope);
    const { token: answered } = await createTeamInvite(clientFor(admin), scope);
    await acceptTeamInvite(use(b), answered);
    await replaceTeamKey(use(a), scope);
    await expect(acceptTeamInvite(use(c), token)).rejects.toThrow(
      /invalid or expired invite/,
    );
    // Whoever answered before that isn't left behind.
    use(a);
    expect(teamKeys.confirmedTeammates(scope).map((t) => t.userId)).toEqual([
      invitee,
    ]);
    const key = await sealingKey(scope, admin);
    await sync(use(b));
    expect(await sealingKey(scope, invitee)).toBe(key);
  });

  it("someone who had to reset their passphrase comes back with a new link", async () => {
    await invite(b);
    await sync(use(a));
    await sync(use(b));
    const key = await sealingKey(scope, invitee);
    const reset = await newDevice(invitee);
    await sync(use(reset));
    expect(await sealingKey(scope, invitee)).toBeUndefined();
    expect((await invite(reset)).keys).toBe("waiting");
    await sync(use(a));
    await sync(use(reset));
    expect(await sealingKey(scope, invitee)).toBe(key);
    await sync(secondDevice(reset));
    expect(await sealingKey(scope, invitee)).toBe(key);
  });

  it("a team from before the update gets a new key with the first link", async () => {
    // As an older Lore left it: the key wrapped without saying by whom, and no proofs.
    const old = crypto.generateDek();
    const legacy = async (device: Device) => {
      use(device);
      const wrap = await crypto.wrapDekForMember(
        keystore.getAccountIdentity().publicKey,
        old,
      );
      db()
        .query(
          "INSERT OR REPLACE INTO scope_keys (scope_id, member_user_id, wrapped_dek, key_epoch, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 1)",
        )
        .run(scope, device.uid, wrap);
      db().exec("DELETE FROM kv_meta WHERE key LIKE 'sync.team%'");
      await h.client.query(
        "insert into public.scope_keys (scope_id, author_id, member_user_id, wrapped_dek, key_epoch) values ($1,$2::uuid,$2::text,$3,0)",
        [scope, device.uid, Buffer.from(wrap).toString("base64")],
      );
      await teamKeys.adoptExistingTeamKeys();
    };
    await h.client.query("delete from public.scope_keys where scope_id=$1", [
      scope,
    ]);
    await h.client.query(
      "insert into public.scope_members (scope_id, user_id, role) values ($1,$2,'editor')",
      [scope, invitee],
    );
    await h.client.query(
      "delete from public.team_member_proofs where scope_id=$1",
      [scope],
    );
    await legacy(b);
    await legacy(a);
    // Both keep working with the key they have, and the key vouches for nobody.
    for (const device of [a, b]) {
      await sync(use(device));
      expect(await sealingKey(scope, device.uid)).toBe(
        Buffer.from(old).toString("hex"),
      );
    }
    expect(await proofs(scope)).toEqual([]);

    const { token, replacedKey } = await createTeamInvite(use(a), scope);
    expect(replacedKey).toBe(true);
    expect(await sealingKey(scope, admin)).not.toBe(
      Buffer.from(old).toString("hex"),
    );
    expect((await acceptTeamInvite(use(b), token)).keys).toBe("waiting");
    await sync(use(a));
    await sync(use(b));
    const keys = await teamKeys.loadTeamKeys(scope, invitee);
    expect(keys.sealingEpoch).toBe(1);
    expect(Buffer.from(keys.trusted.get(0) as Uint8Array)).toEqual(
      Buffer.from(old),
    );
    // The next link doesn't change the key again.
    expect((await createTeamInvite(use(a), scope)).replacedKey).toBe(false);
  });

  it("replace_scope_key: admins only, with a key for themselves and current members", async () => {
    const call = (uid: string, params: Record<string, unknown> = {}) =>
      clientFor(uid)
        .rpc("replace_scope_key", {
          p_scope: scope,
          p_expected_epoch: 0,
          p_wraps: [{ member_user_id: uid, wrapped_dek: "AA==" }],
          ...params,
        })
        .then((r) => r.error?.message ?? `epoch ${r.data as number}`);
    const own = { member_user_id: admin, wrapped_dek: "AA==" };

    expect(await call(invitee)).toMatch(/only a scope admin/);
    expect(await call(third)).toMatch(/only a scope admin/);
    expect(await call(admin, { p_scope: admin })).toMatch(/only a team/);
    expect(await call(admin, { p_expected_epoch: 1 })).toMatch(/concurrently/);
    expect(await call(admin, { p_wraps: [] })).toMatch(/include the caller/);
    expect(await call(admin, { p_wraps: own })).toMatch(/must be an array/);
    for (const wrap of [
      { member_user_id: third, wrapped_dek: "AA==" },
      { member_user_id: "eph:x", wrapped_dek: "AA==" },
      { member_user_id: invitee, wrapped_dek: "" },
      { member_user_id: invitee, wrapped_dek: "A".repeat(4097) },
      { member_user_id: invitee, wrapped_dek: null },
      { member_user_id: invitee },
      { wrapped_dek: "AA==" },
      "text",
    ])
      expect(await call(admin, { p_wraps: [own, wrap] })).toMatch(
        /for a current team member/,
      );
    expect(await call(admin, { p_wraps: [own, own] })).toMatch(/duplicate key/);
    // Nothing of that left a trace, and the epoch moves with the wraps.
    expect((await rowsFor(scope, admin)).map((r) => r.e)).toEqual([0]);
    expect(await call(admin)).toBe("epoch 1");
    expect((await rowsFor(scope, admin)).map((r) => r.e)).toEqual([0, 1]);
  });

  it("put_team_key_wrap: your own, or as an admin what someone doesn't have yet", async () => {
    await h.client.query(
      "insert into public.scope_members (scope_id, user_id, role) values ($1,$2,'editor')",
      [scope, invitee],
    );
    const put = (uid: string, params: Record<string, unknown> = {}) =>
      clientFor(uid)
        .rpc("put_team_key_wrap", {
          p_scope: scope,
          p_user: uid,
          p_epoch: 0,
          p_wrapped: "BBBB",
          ...params,
        })
        .then((r) => r.error?.message ?? (r.data as boolean));
    const forB = { p_user: invitee };

    expect(await put(third)).toMatch(/only a scope admin/);
    expect(await put(invitee, { p_user: admin })).toMatch(/only a scope admin/);
    expect(await put(admin, { p_user: null })).toMatch(/not a member/);
    expect(await put(admin, { p_user: third })).toMatch(/not a member/);
    expect(await put(admin, { p_scope: admin })).toMatch(/only a team/);
    for (const p_epoch of [-1, 1, null])
      expect(await put(admin, { ...forB, p_epoch })).toMatch(/unknown key/);
    // The admin may fill a gap or a placeholder, but not replace a key.
    expect(await put(admin, { ...forB, p_wrapped: "AA==" })).toBe(true);
    expect(await put(admin, { ...forB, p_wrapped: "CCCC" })).toBe(true);
    expect(await put(admin, { ...forB, p_wrapped: "DDDD" })).toBe(false);
    expect((await rowsFor(scope, invitee)).map((r) => r.w)).toEqual(["CCCC"]);
    // Everyone may replace their own.
    expect(await put(invitee)).toBe(true);
    expect((await rowsFor(scope, invitee)).map((r) => r.w)).toEqual(["BBBB"]);
    expect(await put(admin, { p_wrapped: "A".repeat(5000) })).not.toBe(true);
  });

  it("team_member_proofs: members read all and write their own, admins the rest", async () => {
    await h.client.query(
      "insert into public.scope_members (scope_id, user_id, role) values ($1,$2,'editor')",
      [scope, invitee],
    );
    const row = (user_id: string, over: Record<string, unknown> = {}) => ({
      scope_id: scope,
      key_epoch: 0,
      user_id,
      maker: "eph:x",
      public_key: "k",
      proof: "p",
      ...over,
    });
    const insert = (uid: string, r: Record<string, unknown>) =>
      clientFor(uid)
        .from("team_member_proofs")
        .insert(r)
        .then((x) => x.error?.message ?? "ok");
    const seen = (uid: string) =>
      clientFor(uid)
        .from("team_member_proofs")
        .select("user_id, maker")
        .eq("scope_id", scope)
        .then((r) => r.data?.length);

    expect(await insert(invitee, row(invitee))).toBe("ok");
    expect(await insert(invitee, row(admin))).toMatch(/row-level security/);
    expect(await insert(third, row(third))).toMatch(/row-level security/);
    expect(await insert(admin, row(third))).toMatch(/row-level security/);
    expect(await insert(admin, row(invitee, { maker: "team" }))).toBe("ok");
    expect(await insert(invitee, row(invitee, { maker: "me" }))).toMatch(
      /check constraint/,
    );
    expect(
      await insert(
        invitee,
        row(invitee, { maker: "eph:y", proof: "x".repeat(129) }),
      ),
    ).toMatch(/size_ck/);
    expect(await seen(invitee)).toBe(3); // with the admin's own
    expect(await seen(third)).toBe(0);
    const update = await clientFor(admin)
      .from("team_member_proofs")
      .update({ proof: "z" })
      .eq("scope_id", scope);
    expect(update.error?.message).toMatch(/permission denied/);
    // Members can't delete, admins can.
    const remove = (uid: string) =>
      clientFor(uid)
        .from("team_member_proofs")
        .delete()
        .eq("scope_id", scope)
        .eq("user_id", invitee);
    await remove(invitee);
    expect(await seen(admin)).toBe(3);
    await remove(admin);
    expect(await seen(admin)).toBe(1);
  });
});
