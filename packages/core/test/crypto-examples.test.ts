/**
 * Values that Lore 0.41.1 made, for every format it stores on the sync server. They must
 * open forever: a change that breaks one makes existing data unreadable, and a round trip
 * in the other tests wouldn't notice, because it changes both sides at once.
 *
 * Never regenerate these to make a test pass. A new format gets new examples next to them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAad,
  deriveKek,
  identityPublicKey,
  open,
  parseHeader,
  unwrapDek,
  unwrapDekAuthenticated,
  unwrapTeamKeys,
  unwrapWithKek,
} from "../src/crypto";
import { db } from "../src/db";
import { keystore, teamKeys } from "../src/index";

const EXAMPLES = {
  envelope:
    "TEUBAAAAB0faYCYGh7BzKCukZZ2ggRn3ejQ338J+0vCZ6wLR7DyNhpJ0EslednRpngG4iQ==",
  plainWrap:
    "AR5T1KbzWdEItTlg+lv0d3JQOWbQAwq2UIweqW+2VLNuDfyrXq29dsMuth5wacAM4b7ZSH9stmsIKWkYxa8gGGz7xxriH+j/8dUhd02Nb7QI",
  personalWrap:
    "Apow6TDca1kYa1VKwEIP15ahYy2VWcKD/CvIvb/ILJ8oWFq9YwpVL7c7vMDXIg9x94KN5N0PAoWC2h8HGEwEFWryUjisQxdVYnCVhquBHmk5",
  teamWrap:
    "AyWAu7Ticwf2HZdAIXmSela+qIsMQgdlIVaGyRcrY3lQc4B3BSPl/UpA+FOSBjNt1E6Y1/08MaQ8/e314Bv5FkkSNDgZAWMsqDvkuFJ+CwHcPKG+iQUBiHN2dQVTpjDq5YEM0sGVojxD9cQa/mZQNcpXHXiGnbzzAw==",
  escrow:
    "TEUBAAAAAEpGyCXmQKHYhGCrCIzJqapkD0L4QZIbB10HIAJx6rtdIEpyDbgvG4ORWaEqw4/EFOZonkeV9AnSFgetQ9VvnPa3ZLw93FAQQA==",
  teamProof: "0ErJhPmJRjl6RCXUojfq/d4WNueCniF66BKmBwXbiHQ=",
  inviteProof: "xC+AYF5wcaiD8qpk2oZq2OXfI3tSAUqAu14l395yVQY=",
  inviteId: "eph:Xf7dO2vUf2+ijuFdlp1bsOpTd01Ii9r53xxuASSz7yI=",
  inviteSecret: "nzjBUgn1OyZoQaQEknos7jygXIGVi6m82F/yzRgn/2U=",
  inviteWrap:
    "TEUBAAAAB+7oBeruyKc491daCtWKSHrq0kE1aFfBD3TmlEmQR7I0jENKNoRr71IC6xN2Nqg/qKVYvij80Xo/o08ehar1tcDCddlAggMGiR/tCydwwnse",
};

const bytes = (value: string) => new Uint8Array(Buffer.from(value, "base64"));
const base64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const filled = (value: number) => new Uint8Array(32).fill(value);
const keypair = (value: number) => ({
  secretKey: filled(value),
  publicKey: identityPublicKey(filled(value)),
});

const alice = keypair(1);
const bob = keypair(2);
const KEY_6 = filled(16);
const KEY_7 = filled(17);
const CONTEXT = { scopeId: "scope", memberUserId: "bob", keyEpoch: 7 };
const TEAM = {
  sealingEpoch: 7,
  newestEpoch: 7,
  vouchingEpoch: 7,
  trusted: new Map([[7, KEY_7]]),
  deks: new Map([[7, KEY_7]]),
};

beforeEach(() => {
  db().exec(
    "DELETE FROM account_identity; DELETE FROM account_escrow; DELETE FROM kv_meta WHERE key LIKE 'sync.tea%'",
  );
  db()
    .query(
      "INSERT INTO account_identity (id, public_key, secret_key, created_at) VALUES (1,?,?,1)",
    )
    .run(Buffer.from(alice.publicKey), Buffer.from(alice.secretKey));
  keystore.lock();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("values made by Lore 0.41.1", () => {
  it("encrypted text", () => {
    const sealed = bytes(EXAMPLES.envelope);
    expect(parseHeader(sealed)).toMatchObject({ schemeId: 1, keyEpoch: 7 });
    const context = buildAad("scope", "knowledge", "title", "id-1");
    expect(Buffer.from(open(KEY_7, sealed, context)).toString()).toBe("hello");
  });

  it("a key wrapped without proof of who made it", async () => {
    expect(await unwrapDek(bob.secretKey, bytes(EXAMPLES.plainWrap))).toEqual(
      KEY_7,
    );
  });

  it("a personal key", async () => {
    const key = await unwrapDekAuthenticated(
      bob.secretKey,
      alice.publicKey,
      bytes(EXAMPLES.personalWrap),
      CONTEXT,
    );
    expect(key).toEqual(KEY_7);
  });

  it("a team's keys", async () => {
    const keys = await unwrapTeamKeys(
      bob.secretKey,
      alice.publicKey,
      bytes(EXAMPLES.teamWrap),
      CONTEXT,
    );
    expect(keys).toEqual(
      new Map([
        [7, KEY_7],
        [6, KEY_6],
      ]),
    );
  });

  it("an account key locked with a passphrase", () => {
    const params = { t: 1, m: 256, p: 1 };
    const kek = deriveKek("passphrase", new Uint8Array(16).fill(9), params);
    expect(unwrapWithKek(kek, bytes(EXAMPLES.escrow))).toEqual(alice.secretKey);
  });

  it("proofs of who a key belongs to", () => {
    const proof = teamKeys.proveMember("scope", TEAM, {
      userId: "bob",
      publicKey: bob.publicKey,
    });
    expect(base64(proof)).toBe(EXAMPLES.teamProof);
    const answer = teamKeys.answerInvite("scope", "alice", filled(3), 7);
    expect(base64(answer)).toBe(EXAMPLES.inviteProof);
  });

  it("an invite", () => {
    expect(teamKeys.inviteMemberId(keypair(3))).toBe(EXAMPLES.inviteId);

    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-10") });
    const secret = bytes(EXAMPLES.inviteSecret);
    const invite = { secretKey: secret, publicKey: identityPublicKey(secret) };
    const member = { userId: "alice", publicKey: alice.publicKey };
    const stored = {
      userId: teamKeys.inviteMemberId(invite),
      wrappedDek: bytes(EXAMPLES.inviteWrap),
    };
    const answer = teamKeys.answerInvite("scope", "alice", secret, 7);
    expect(
      teamKeys.checkInviteAnswer("scope", TEAM, stored, member, answer),
    ).toEqual(invite);
  });
});
