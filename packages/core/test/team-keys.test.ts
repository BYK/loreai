/**
 * Team encryption keys (#827): who gets them, and which ones this device believes. The
 * "server" in these tests is whoever writes into scope_keys. Local SQLite only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateDek,
  generateIdentityKeypair,
  type Keypair,
  unwrapTeamKeys,
  wrapDekForMember,
  wrapTeamKeys,
} from "../src/crypto/keys";
import { db } from "../src/db";
import { keystore, teamKeys } from "../src/index";

const A = "11111111-1111-1111-1111-111111111111"; // the admin
const B = "22222222-2222-2222-2222-222222222222"; // a teammate
const TEAM = "33333333-3333-3333-3333-333333333333";

const hex = (key: Uint8Array | undefined) =>
  key && Buffer.from(key).toString("hex");
const ctx = (keyEpoch: number, memberUserId = B, scopeId = TEAM) => ({
  scopeId,
  memberUserId,
  keyEpoch,
});

/** Continue as another person's (or a fresh) device: nothing local but the identity. */
function useDevice(identity: Keypair): void {
  db().exec(
    "DELETE FROM account_identity; DELETE FROM account_escrow; DELETE FROM scope_keys;" +
      " DELETE FROM kv_meta WHERE key LIKE 'sync.tea%'",
  );
  db()
    .query(
      "INSERT INTO account_identity (id, public_key, secret_key, created_at) VALUES (1,?,?,?)",
    )
    .run(Buffer.from(identity.publicKey), Buffer.from(identity.secretKey), 1);
  keystore.lock();
}

function fromServer(userId: string, keyEpoch: number, wrapped: Uint8Array) {
  keystore.putWrappedScopeKey(TEAM, userId, wrapped, keyEpoch, 1);
}

let admin: Keypair;
let teammate: Keypair;
const adminMember = () => ({ userId: A, publicKey: admin.publicKey });
const teammateMember = () => ({ userId: B, publicKey: teammate.publicKey });

beforeEach(() => {
  admin = generateIdentityKeypair();
  teammate = generateIdentityKeypair();
  useDevice(admin);
});

/** As the admin: a team with a first key, stored. */
async function createTeam() {
  const prepared = await teamKeys.prepareTeamKey(TEAM, 0, new Map(), [
    adminMember(),
  ]);
  await teamKeys.storeTeamKey(A, prepared);
  return prepared;
}

describe("taking over keys", () => {
  it("reads a confirmed teammate's keys, the earlier ones too, and seals with the newest", async () => {
    const first = await createTeam();
    const second = await teamKeys.prepareTeamKey(TEAM, 1, first.keys, [
      adminMember(),
      teammateMember(),
    ]);
    const forB = second.wraps[1].wrappedDek;

    useDevice(teammate);
    fromServer(B, 1, forB);
    teamKeys.confirmKey(TEAM, A, admin.publicKey);
    const keys = await teamKeys.loadTeamKeys(TEAM, B);
    expect(keys.sealingEpoch).toBe(1);
    expect(hex(keys.deks.get(0))).toBe(hex(first.keys.get(0)));
    expect(hex(keys.deks.get(1))).toBe(hex(second.keys.get(1)));

    // Taken over for good: a new key of the admin's doesn't lock us out of the old ones.
    teamKeys.confirmKey(TEAM, A, generateIdentityKeypair().publicKey);
    expect((await teamKeys.loadTeamKeys(TEAM, B)).sealingEpoch).toBe(1);
  });

  it("does not use a key whose maker isn't confirmed, nor an older one instead", async () => {
    const first = await createTeam();
    const forB = await teamKeys.wrapCurrentTeamKeys(
      TEAM,
      await teamKeys.loadTeamKeys(TEAM, A),
      teammateMember(),
    );
    const stranger = generateIdentityKeypair();
    const foreign = new Map([[1, generateDek()]]);

    useDevice(teammate);
    teamKeys.confirmKey(TEAM, A, admin.publicKey);
    fromServer(B, 0, forB.wrappedDek);
    expect((await teamKeys.loadTeamKeys(TEAM, B)).sealingEpoch).toBe(0);

    for (const wrapped of [
      await wrapTeamKeys(stranger, teammate.publicKey, foreign, ctx(1)),
      await wrapDekForMember(teammate.publicKey, generateDek()),
      teamKeys.NO_KEY_YET,
    ]) {
      fromServer(B, 1, wrapped);
      const keys = await teamKeys.loadTeamKeys(TEAM, B);
      expect(keys.sealingEpoch).toBeNull();
      expect(keys.newestEpoch).toBe(1);
      expect([...keys.trusted.keys()]).toEqual([0]);
      expect(hex(keys.deks.get(0))).toBe(hex(first.keys.get(0)));
    }
  });

  it("does not accept a wrap for another team, member or epoch", async () => {
    const key = new Map([
      [0, generateDek()],
      [1, generateDek()],
    ]);
    useDevice(teammate);
    teamKeys.confirmKey(TEAM, A, admin.publicKey);
    for (const other of [ctx(1), ctx(0, A), ctx(0, B, "another-team")]) {
      fromServer(
        B,
        0,
        await wrapTeamKeys(admin, teammate.publicKey, key, other),
      );
      expect((await teamKeys.loadTeamKeys(TEAM, B)).sealingEpoch).toBeNull();
    }
  });

  it("a confirmation counts for one team only", async () => {
    await createTeam();
    const forB = await teamKeys.wrapCurrentTeamKeys(
      TEAM,
      await teamKeys.loadTeamKeys(TEAM, A),
      teammateMember(),
    );
    useDevice(teammate);
    teamKeys.confirmKey("another-team", A, admin.publicKey);
    fromServer(B, 0, forB.wrappedDek);
    expect((await teamKeys.loadTeamKeys(TEAM, B)).sealingEpoch).toBeNull();
  });

  it("a teammate's newly confirmed key replaces the one from before", () => {
    const before = generateIdentityKeypair().publicKey;
    teamKeys.confirmKey(TEAM, B, before);
    teamKeys.markKeyGiven(TEAM, B, 0);
    teamKeys.confirmKey(TEAM, B, before); // the same again: nothing to give again
    expect(teamKeys.confirmedTeammates(TEAM)).toEqual([
      { userId: B, publicKey: before, given: 0 },
    ]);
    teamKeys.confirmKey(TEAM, B, teammate.publicKey);
    expect(teamKeys.confirmedTeammates(TEAM)).toEqual([
      { userId: B, publicKey: teammate.publicKey, given: null },
    ]);
  });

  it("the server can't replace a key this device took over", async () => {
    const { keys } = await createTeam();
    const planted = await wrapDekForMember(admin.publicKey, generateDek());
    expect(await teamKeys.acceptsRemoteTeamKeys(TEAM, A, 0, planted)).toBe(
      false,
    );
    expect(await teamKeys.acceptsRemoteTeamKeys(TEAM, A, 1, planted)).toBe(
      true, // stored, but not trusted
    );
    expect(hex((await teamKeys.loadTeamKeys(TEAM, A)).trusted.get(0))).toBe(
      hex(keys.get(0)),
    );
    // One that never opened may be replaced by a better one.
    fromServer(A, 1, planted);
    expect(
      await teamKeys.acceptsRemoteTeamKeys(TEAM, A, 1, teamKeys.NO_KEY_YET),
    ).toBe(true);
    expect(await teamKeys.acceptsRemoteTeamKeys(TEAM, A, 1, planted)).toBe(
      false, // the same one again
    );
  });

  it("another device of the same account needs no confirmation for its own keys", async () => {
    const { wraps } = await createTeam();
    useDevice(admin);
    fromServer(A, 0, wraps[0].wrappedDek);
    expect((await teamKeys.loadTeamKeys(TEAM, A)).sealingEpoch).toBe(0);
  });
});

describe("teams from before keys had to be confirmed", () => {
  it("keeps the keys this device already has, once, and before anything is pulled", async () => {
    const old = [generateDek(), generateDek()];
    fromServer(A, 0, await wrapDekForMember(admin.publicKey, old[0]));
    fromServer(A, 1, await wrapDekForMember(admin.publicKey, old[1]));
    fromServer(B, 1, await wrapDekForMember(teammate.publicKey, old[1]));
    await teamKeys.adoptExistingTeamKeys();
    const keys = await teamKeys.loadTeamKeys(TEAM, A);
    expect(keys.sealingEpoch).toBe(1);
    expect([...keys.trusted].map(([, k]) => hex(k))).toEqual(old.map(hex));
    // The server may know them, so they are no basis for confirming anyone.
    expect(keys.vouchingEpoch).toBeNull();
    for (const useKeys of [
      () => teamKeys.proveMember(TEAM, keys, teammateMember()),
      () => teamKeys.makeInvite(TEAM, keys, { offline: false }),
      () => teamKeys.wrapCurrentTeamKeys(TEAM, keys, teammateMember()),
    ])
      await expect(async () => useKeys()).rejects.toThrow(/no confirmed key/);

    // A replacement can.
    await teamKeys.storeTeamKey(
      A,
      await teamKeys.prepareTeamKey(TEAM, 2, keys.trusted, [adminMember()]),
    );
    expect((await teamKeys.loadTeamKeys(TEAM, A)).vouchingEpoch).toBe(2);

    // From now on, a key of the old kind comes from the server.
    fromServer(A, 3, await wrapDekForMember(admin.publicKey, generateDek()));
    await teamKeys.adoptExistingTeamKeys();
    expect((await teamKeys.loadTeamKeys(TEAM, A)).sealingEpoch).toBeNull();
  });

  it("a new device reads with an old kind of key, but doesn't pass it on or seal with it", async () => {
    await teamKeys.adoptExistingTeamKeys(); // nothing here yet
    const dek = generateDek();
    fromServer(A, 0, await wrapDekForMember(admin.publicKey, dek));
    const keys = await teamKeys.loadTeamKeys(TEAM, A);
    expect(hex(keys.deks.get(0))).toBe(hex(dek));
    expect(keys.sealingEpoch).toBeNull();
    expect(keys.trusted.size).toBe(0);
    await expect(
      teamKeys.wrapCurrentTeamKeys(TEAM, keys, teammateMember()),
    ).rejects.toThrow(/no confirmed key/);
  });
});

describe("members vouched for with the team's key", () => {
  /** The keys of two devices that both have the team's key. */
  async function sharedKeys() {
    await createTeam();
    return teamKeys.loadTeamKeys(TEAM, A);
  }

  it("confirms them to whoever else has the key", async () => {
    const keys = await sharedKeys();
    const proof = teamKeys.proveMember(TEAM, keys, teammateMember());
    expect(teamKeys.confirmVouched(TEAM, keys, teammateMember(), proof)).toBe(
      true,
    );
    expect(teamKeys.confirmedTeammates(TEAM)).toEqual([
      { ...teammateMember(), given: null },
    ]);
  });

  it("does not hold for another key, person, team, epoch or team key", async () => {
    const keys = await sharedKeys();
    const proof = teamKeys.proveMember(TEAM, keys, teammateMember());
    const swapped = { ...teammateMember(), publicKey: admin.publicKey };
    const foreign = new Map([[0, generateDek()]]);
    const later = new Map(keys.trusted).set(
      1,
      keys.trusted.get(0) as Uint8Array,
    );
    for (const [team, k, member] of [
      [TEAM, keys, swapped],
      [TEAM, keys, { ...teammateMember(), userId: "someone-else" }],
      ["another-team", keys, teammateMember()],
      [TEAM, { ...keys, vouchingEpoch: 1, trusted: later }, teammateMember()],
      [TEAM, { ...keys, trusted: foreign }, teammateMember()],
    ] as const)
      expect(teamKeys.confirmVouched(team, k, member, proof)).toBe(false);
    expect(
      teamKeys.confirmVouched(TEAM, keys, teammateMember(), new Uint8Array()),
    ).toBe(false);
    expect(teamKeys.confirmedTeammates(TEAM)).toEqual([]);
  });
});

describe("invite links", () => {
  /** As the admin: a team, and a link for it. */
  async function teamWithInvite(offline = false) {
    const { keys: deks } = await createTeam();
    const keys = await teamKeys.loadTeamKeys(TEAM, A);
    return {
      dek: deks.get(0),
      keys,
      ...(await teamKeys.makeInvite(TEAM, keys, { offline })),
    };
  }

  it("the invitee proves their key, and knows the team's keys by the link", async () => {
    const { dek, keys, invite, wrap } = await teamWithInvite();
    useDevice(teammate);
    const proof = teamKeys.answerInvite(TEAM, B, invite.secretKey, 0);
    expect(teamKeys.awaitsInviteKeys(TEAM)).toBe(true);

    const checked = teamKeys.checkInviteAnswer(
      TEAM,
      keys,
      wrap,
      teammateMember(),
      proof,
    );
    expect(checked).toEqual(invite);
    const forB = await wrapTeamKeys(
      invite,
      teammate.publicKey,
      keys.trusted,
      ctx(0),
    );
    // A key that doesn't come from the link is not taken.
    fromServer(
      B,
      0,
      await wrapTeamKeys(admin, teammate.publicKey, keys.trusted, ctx(0)),
    );
    expect((await teamKeys.loadTeamKeys(TEAM, B)).sealingEpoch).toBeNull();
    fromServer(B, 0, forB);
    const own = await teamKeys.loadTeamKeys(TEAM, B);
    expect(own).toMatchObject({ sealingEpoch: 0, vouchingEpoch: 0 });
    expect(hex(own.trusted.get(0))).toBe(hex(dek));
    // The link is spent: it makes no further keys genuine.
    expect(teamKeys.awaitsInviteKeys(TEAM)).toBe(false);
    fromServer(
      B,
      1,
      await wrapTeamKeys(
        invite,
        teammate.publicKey,
        new Map([[1, generateDek()]]),
        ctx(1),
      ),
    );
    expect((await teamKeys.loadTeamKeys(TEAM, B)).sealingEpoch).toBeNull();
  });

  it("the server can't answer one, nor put its own key into an answer", async () => {
    const { keys, invite, wrap } = await teamWithInvite();
    const eve = generateIdentityKeypair();
    const server = { userId: "eve", publicKey: eve.publicKey };
    const answer = (secret: Uint8Array) => {
      useDevice(teammate);
      return teamKeys.answerInvite(TEAM, B, secret, 0);
    };
    const real = answer(invite.secretKey);
    const check = (
      member: { userId: string; publicKey: Uint8Array },
      proof: Uint8Array,
      stored = wrap,
      team = TEAM,
    ) => teamKeys.checkInviteAnswer(team, keys, stored, member, proof);
    expect(check(teammateMember(), real)).not.toBeNull();
    expect(check(server, real)).toBeNull();
    expect(check({ ...server, userId: B }, real)).toBeNull();
    expect(check(teammateMember(), answer(eve.secretKey))).toBeNull();
    expect(check(teammateMember(), new Uint8Array(32))).toBeNull();
    expect(check(teammateMember(), real, wrap, "another-team")).toBeNull();
    // Nor swap in an invite of its own: it can't seal one under the team's key.
    const other = await teamKeys.makeInvite(
      TEAM,
      { ...keys, trusted: new Map([[0, generateDek()]]) },
      { offline: false },
    );
    const forOther = answer(other.invite.secretKey);
    expect(check(teammateMember(), forOther, other.wrap)).toBeNull();
    expect(
      check(teammateMember(), forOther, {
        ...wrap,
        userId: other.wrap.userId,
      }),
    ).toBeNull();
  });

  it("ends after 14 days, and with the key it was made under", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { keys, invite, wrap } = await teamWithInvite();
      useDevice(teammate);
      const proof = teamKeys.answerInvite(TEAM, B, invite.secretKey, 0);
      const check = (k = keys) =>
        teamKeys.checkInviteAnswer(TEAM, k, wrap, teammateMember(), proof);
      vi.advanceTimersByTime(14 * 24 * 60 * 60 * 1000);
      expect(check()).not.toBeNull();
      const replaced = new Map(keys.trusted).set(1, generateDek());
      expect(
        check({ ...keys, vouchingEpoch: 1, trusted: replaced }),
      ).toBeNull();
      vi.advanceTimersByTime(1);
      expect(check()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an offline one gives whoever holds it the keys right away", async () => {
    const { dek, invite, wrap } = await teamWithInvite(true);
    useDevice(teammate);
    await teamKeys.keepInviteKeys(
      TEAM,
      B,
      invite.secretKey,
      wrap.wrappedDek,
      0,
    );
    const own = await teamKeys.loadTeamKeys(TEAM, B);
    expect(own.vouchingEpoch).toBe(0);
    expect(hex(own.trusted.get(0))).toBe(hex(dek));
  });

  it("the server can't make the keys of an offline one: it lacks the secret", async () => {
    const invite = generateIdentityKeypair();
    const inviteId = teamKeys.inviteMemberId(invite);
    useDevice(teammate);
    for (const forged of [
      await wrapTeamKeys(
        generateIdentityKeypair(),
        invite.publicKey,
        new Map([[0, generateDek()]]),
        ctx(0, inviteId),
      ),
      await wrapDekForMember(invite.publicKey, generateDek()),
    ])
      await expect(
        teamKeys.keepInviteKeys(TEAM, B, invite.secretKey, forged, 0),
      ).rejects.toThrow();
    expect((await teamKeys.loadTeamKeys(TEAM, B)).newestEpoch).toBeNull();
  });
});

describe("wrapTeamKeys", () => {
  it("stays within the server's size limit, dropping the oldest keys", async () => {
    const many = new Map(
      Array.from({ length: 200 }, (_, epoch) => [epoch, generateDek()]),
    );
    const wrapped = await wrapTeamKeys(
      admin,
      teammate.publicKey,
      many,
      ctx(199),
    );
    expect(Buffer.from(wrapped).toString("base64").length).toBeLessThan(4096);
    const back = await unwrapTeamKeys(
      teammate.secretKey,
      admin.publicKey,
      wrapped,
      ctx(199),
    );
    expect(hex(back.get(199))).toBe(hex(many.get(199)));
    expect(back.has(0)).toBe(false);
  });

  it("needs the current key", async () => {
    await expect(
      wrapTeamKeys(
        admin,
        teammate.publicKey,
        new Map([[0, generateDek()]]),
        ctx(1),
      ),
    ).rejects.toThrow(/current key is missing/);
  });
});

describe("without a key that can vouch", () => {
  it("neither proves, invites nor passes keys on", async () => {
    const keys = await teamKeys.loadTeamKeys(TEAM, A);
    expect(keys).toMatchObject({ sealingEpoch: null, vouchingEpoch: null });
    const message = /no confirmed key for the team/;
    const member = teammateMember();
    expect(() => teamKeys.proveMember(TEAM, keys, member)).toThrow(message);
    await expect(
      teamKeys.makeInvite(TEAM, keys, { offline: false }),
    ).rejects.toThrow(message);
    await expect(
      teamKeys.wrapCurrentTeamKeys(TEAM, keys, member),
    ).rejects.toThrow(message);
  });
});

describe("remembered teammates", () => {
  const teammates = () =>
    teamKeys
      .confirmedTeammates(TEAM)
      .map(({ userId, given }) => [userId, given]);

  it("notes who was given which key, except for strangers and ourselves", async () => {
    teamKeys.confirmKey(TEAM, B, teammate.publicKey);
    expect(teammates()).toEqual([[B, null]]);
    teamKeys.markKeyGiven(TEAM, "stranger", 0);
    const prepared = await teamKeys.prepareTeamKey(TEAM, 4, new Map(), [
      adminMember(),
      teammateMember(),
    ]);
    teamKeys.confirmKey(TEAM, A, admin.publicKey);
    await teamKeys.storeTeamKey(A, prepared);
    expect(teammates()).toEqual([
      [A, null],
      [B, 4],
    ]);
  });

  it("forgets one who was removed, and only them", () => {
    teamKeys.confirmKey(TEAM, A, admin.publicKey);
    teamKeys.confirmKey(TEAM, B, teammate.publicKey);
    teamKeys.forgetTeammate(TEAM, B);
    expect(teammates()).toEqual([[A, null]]);
  });
});
