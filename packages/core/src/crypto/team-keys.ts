/**
 * Team encryption keys (#827): which keys to trust, and whose.
 *
 * The sync server stores who is in a team and the wrapped team keys. It must not be able to
 * read the team's data, so nothing it says about KEYS counts by itself:
 *  - An invite link carries a secret that the server never sees. The invitee uses it to
 *    prove which key is theirs, and whoever has the team's key uses it to wrap the team's
 *    keys, so both sides know that nobody was swapped in ({@link answerInvite}).
 *  - From then on the team key itself vouches: whoever holds it can prove members' keys to
 *    the others ({@link proveMember}). That is how a second admin, or someone's other
 *    device, learns whom to trust.
 *  - A team's keys are only wrapped to teammates confirmed in one of these two ways, and
 *    only taken from them or from this account (HPKE Auth mode, crypto.wrapTeamKeys). They
 *    are then wrapped again to our own identity, so that a later change of the teammate's
 *    key can't lock us out.
 *  - If the newest key does not come from someone we confirmed, nothing is uploaded to the
 *    team until it does. An older key could be one that a removed teammate still has.
 *
 * Not covered: a removed teammate who works together with the server can keep pretending
 * to be in the team, because the member list itself comes from the server.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { db, getKV, setKV, withSyncApplying } from "../db";
import { buildAad, open, seal } from "./envelope";
import {
  generateDek,
  generateIdentityKeypair,
  identityPublicKey,
  type Keypair,
  unwrapDek,
  unwrapTeamKeys,
  wrapTeamKeys,
} from "./keys";
import {
  getAccountIdentity,
  hasAccountIdentity,
  putWrappedScopeKey,
} from "./keystore";

// ---------------------------------------------------------------------------
// Confirmed teammates
// ---------------------------------------------------------------------------

function deleteKV(key: string): void {
  db().query("DELETE FROM kv_meta WHERE key = ?").run(key);
}

interface Teammate {
  /** base64 public key. */
  key: string;
  /** The newest key epoch this device has given them, or null. */
  given: number | null;
}

const teammatePrefix = (scopeId: string): string => `sync.teammate.${scopeId}.`;

function readTeammate(scopeId: string, userId: string): Teammate | null {
  const raw = getKV(teammatePrefix(scopeId) + userId);
  return raw ? (JSON.parse(raw) as Teammate) : null;
}

function writeTeammate(scopeId: string, userId: string, t: Teammate): void {
  setKV(teammatePrefix(scopeId) + userId, JSON.stringify(t));
}

/** Remember a teammate's key as confirmed. A different key replaces the one from before. */
export function confirmKey(
  scopeId: string,
  userId: string,
  publicKey: Uint8Array,
): void {
  const key = Buffer.from(publicKey).toString("base64");
  if (readTeammate(scopeId, userId)?.key === key) return;
  writeTeammate(scopeId, userId, { key, given: null });
}

/** Forget a teammate who was removed. They need a new invite link to come back. */
export function forgetTeammate(scopeId: string, userId: string): void {
  deleteKV(teammatePrefix(scopeId) + userId);
}

export interface TeamMember {
  userId: string;
  publicKey: Uint8Array;
}

export interface ConfirmedTeammate extends TeamMember {
  given: number | null;
}

export function confirmedTeammates(scopeId: string): ConfirmedTeammate[] {
  const prefix = teammatePrefix(scopeId);
  const rows = db()
    .query(
      "SELECT key, value FROM kv_meta WHERE substr(key, 1, ?) = ? ORDER BY key",
    )
    .all(prefix.length, prefix) as { key: string; value: string }[];
  return rows.map((row) => {
    const { key, given } = JSON.parse(row.value) as Teammate;
    return {
      userId: row.key.slice(prefix.length),
      publicKey: new Uint8Array(Buffer.from(key, "base64")),
      given,
    };
  });
}

/** Record that a teammate has the team's key up to `keyEpoch`. */
export function markKeyGiven(
  scopeId: string,
  userId: string,
  keyEpoch: number,
): void {
  const teammate = readTeammate(scopeId, userId);
  if (teammate)
    writeTeammate(scopeId, userId, { ...teammate, given: keyEpoch });
}

// ---------------------------------------------------------------------------
// This account's team keys
// ---------------------------------------------------------------------------

/**
 * Stands in for a wrap when the server insists on one for a teammate who isn't confirmed.
 * It holds no key; it tells their device that a newer one exists.
 */
export const NO_KEY_YET = new Uint8Array([0]);

export interface TeamKeys {
  /** The epoch to seal at, or null if the newest key isn't one we trust. */
  sealingEpoch: number | null;
  /** The newest epoch the server has a wrap for us at, whether it opens or not. */
  newestEpoch: number | null;
  /**
   * The newest epoch whose key can vouch for members, or null. Not a key from before keys
   * had to be confirmed, which the server may know, see {@link adoptExistingTeamKeys}.
   */
  vouchingEpoch: number | null;
  /** Keys from this account or a confirmed teammate. Only these may be passed on. */
  trusted: Map<number, Uint8Array>;
  /** Everything that opens, including keys of unknown origin that we only read with. */
  deks: Map<number, Uint8Array>;
}

const wrapContext = (scopeId: string, userId: string, keyEpoch: number) => ({
  scopeId,
  memberUserId: userId,
  keyEpoch,
});

function ownRows(scopeId: string, selfUserId: string) {
  return (
    db()
      .query(
        "SELECT wrapped_dek AS w, key_epoch AS e FROM scope_keys WHERE scope_id = ? AND member_user_id = ? ORDER BY key_epoch",
      )
      .all(scopeId, selfUserId) as { w: unknown; e: number }[]
  ).map((row) => ({
    wrapped: new Uint8Array(row.w as Uint8Array),
    epoch: row.e,
  }));
}

async function opened<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

/** Wrap keys to our own identity and store them, on this device only. */
async function keepTeamKeys(
  scopeId: string,
  selfUserId: string,
  keys: ReadonlyMap<number, Uint8Array>,
  keyEpoch: number,
): Promise<void> {
  const id = getAccountIdentity();
  const wrapped = await wrapTeamKeys(
    id,
    id.publicKey,
    keys,
    wrapContext(scopeId, selfUserId, keyEpoch),
  );
  withSyncApplying(() =>
    putWrappedScopeKey(scopeId, selfUserId, wrapped, keyEpoch, Date.now()),
  );
}

/** Read this account's keys for a team, taking over new ones from confirmed teammates. */
export async function loadTeamKeys(
  scopeId: string,
  selfUserId: string,
): Promise<TeamKeys> {
  const id = getAccountIdentity();
  const trusted = new Map<number, Uint8Array>();
  const readOnly = new Map<number, Uint8Array>();
  const oldEpoch = Number(getKV(oldKeyKv(scopeId)) ?? -1);
  let newestEpoch: number | null = null;
  let vouchingEpoch: number | null = null;
  let newestIsTrusted = false;
  for (const { wrapped, epoch } of ownRows(scopeId, selfUserId)) {
    newestEpoch = epoch;
    const ctx = wrapContext(scopeId, selfUserId, epoch);
    let keys = await opened(
      unwrapTeamKeys(id.secretKey, id.publicKey, wrapped, ctx),
    );
    if (!keys) {
      const invite = pendingInvite(scopeId);
      const makers = confirmedTeammates(scopeId).map((t) => t.publicKey);
      if (invite) makers.push(invite.publicKey);
      for (const maker of makers) {
        keys = await opened(unwrapTeamKeys(id.secretKey, maker, wrapped, ctx));
        if (!keys) continue;
        await keepTeamKeys(scopeId, selfUserId, keys, epoch);
        if (maker === invite?.publicKey) deleteKV(inviteKv(scopeId));
        break;
      }
    }
    newestIsTrusted = keys !== null;
    if (keys && epoch > oldEpoch) vouchingEpoch = epoch;
    if (keys) for (const [e, dek] of keys) trusted.set(e, dek);
    else {
      const dek = await opened(unwrapDek(id.secretKey, wrapped));
      if (dek) readOnly.set(epoch, dek);
    }
  }
  return {
    sealingEpoch: newestIsTrusted ? newestEpoch : null,
    newestEpoch,
    vouchingEpoch,
    trusted,
    deks: new Map([...readOnly, ...trusted]),
  };
}

const ADOPTED_KV = "sync.teamKeysAdopted";
/** Up to which epoch a team's keys are from before keys had to be confirmed. */
const oldKeyKv = (scopeId: string): string => `sync.teamOldKey.${scopeId}`;

/**
 * Teams from before keys had to be confirmed: keep using the keys that this device already
 * has, so that nothing stops working with the update. Runs once per device, and before
 * anything is pulled: later keys of that kind come from the server and are only read with.
 * The server may know these keys, so they don't vouch for anyone. An admin replaces them by
 * inviting someone, or with `lore team rotate-key`.
 */
export async function adoptExistingTeamKeys(): Promise<void> {
  if (getKV(ADOPTED_KV) !== null) return;
  if (hasAccountIdentity()) {
    const id = getAccountIdentity();
    const rows = db()
      .query(
        "SELECT scope_id AS scopeId, member_user_id AS userId, wrapped_dek AS w, key_epoch AS e FROM scope_keys WHERE scope_id <> member_user_id ORDER BY scope_id, key_epoch",
      )
      .all() as { scopeId: string; userId: string; w: unknown; e: number }[];
    const teams = new Map<string, Map<number, Uint8Array>>();
    for (const row of rows) {
      // Teammates' wraps, which an admin's device also has, don't open with our key.
      const dek = await opened(
        unwrapDek(id.secretKey, new Uint8Array(row.w as Uint8Array)),
      );
      if (!dek) continue;
      const keys = teams.get(row.scopeId) ?? new Map<number, Uint8Array>();
      teams.set(row.scopeId, keys.set(row.e, dek));
      await keepTeamKeys(row.scopeId, row.userId, keys, row.e);
      setKV(oldKeyKv(row.scopeId), String(row.e));
    }
  }
  setKV(ADOPTED_KV, "1");
}

/**
 * Whether a pulled wrap may be stored: not in place of a key we already took over, and not
 * if it is the one we have.
 */
export async function acceptsRemoteTeamKeys(
  scopeId: string,
  memberUserId: string,
  keyEpoch: number,
  wrapped: Uint8Array,
): Promise<boolean> {
  const row = ownRows(scopeId, memberUserId).find((r) => r.epoch === keyEpoch);
  if (!row) return true;
  if (Buffer.from(wrapped).equals(row.wrapped) || !hasAccountIdentity())
    return false;
  const id = getAccountIdentity();
  const own = await opened(
    unwrapTeamKeys(
      id.secretKey,
      id.publicKey,
      row.wrapped,
      wrapContext(scopeId, memberUserId, keyEpoch),
    ),
  );
  return own === null;
}

// ---------------------------------------------------------------------------
// Making and passing on keys. Nothing here talks to the server or is stored until the
// caller says that the server took it (storeTeamKey).
// ---------------------------------------------------------------------------

export interface TeamKeyWrap {
  userId: string;
  wrappedDek: Uint8Array;
}

export interface PreparedTeamKey {
  scopeId: string;
  keyEpoch: number;
  keys: Map<number, Uint8Array>;
  wraps: TeamKeyWrap[];
}

/** A fresh key for `keyEpoch`, wrapped to each recipient together with the earlier ones. */
export async function prepareTeamKey(
  scopeId: string,
  keyEpoch: number,
  earlier: ReadonlyMap<number, Uint8Array>,
  recipients: TeamMember[],
): Promise<PreparedTeamKey> {
  const keys = new Map(earlier).set(keyEpoch, generateDek());
  const wraps: TeamKeyWrap[] = [];
  for (const { userId, publicKey } of recipients)
    wraps.push({
      userId,
      wrappedDek: await wrapTeamKeys(
        getAccountIdentity(),
        publicKey,
        keys,
        wrapContext(scopeId, userId, keyEpoch),
      ),
    });
  return { scopeId, keyEpoch, keys, wraps };
}

/** Start using a prepared key, now that the server has it. */
export async function storeTeamKey(
  selfUserId: string,
  prepared: PreparedTeamKey,
): Promise<void> {
  const { scopeId, keyEpoch, keys, wraps } = prepared;
  await keepTeamKeys(scopeId, selfUserId, keys, keyEpoch);
  for (const { userId } of wraps)
    if (userId !== selfUserId) markKeyGiven(scopeId, userId, keyEpoch);
}

/**
 * Wrap the team's keys to one more teammate, or again to ourselves. `sender` is what the
 * recipient knows us by: our identity, or the invite they answered.
 */
export async function wrapCurrentTeamKeys(
  scopeId: string,
  keys: TeamKeys,
  recipient: TeamMember,
  sender: Keypair = getAccountIdentity(),
): Promise<TeamKeyWrap> {
  return {
    userId: recipient.userId,
    wrappedDek: await wrapTeamKeys(
      sender,
      recipient.publicKey,
      keys.trusted,
      wrapContext(scopeId, recipient.userId, vouching(keys).keyEpoch),
    ),
  };
}

// ---------------------------------------------------------------------------
// Proofs that a public key belongs to a member
// ---------------------------------------------------------------------------

/** What a proof is made with: the team's key, or the secret in an invite link. */
type ProofKind = "team" | "invite";

function memberProof(
  kind: ProofKind,
  secret: Uint8Array,
  scopeId: string,
  keyEpoch: number,
  { userId, publicKey }: TeamMember,
): Uint8Array {
  const key = createHmac("sha256", secret)
    .update(`lore-member-proof-v1 ${kind}`)
    .digest();
  return createHmac("sha256", key)
    .update(buildAad(scopeId, String(keyEpoch), userId, publicKey))
    .digest();
}

function proofMatches(expected: Uint8Array, proof: Uint8Array): boolean {
  return proof.length === expected.length && timingSafeEqual(proof, expected);
}

function vouching(keys: TeamKeys): { keyEpoch: number; dek: Uint8Array } {
  const dek =
    keys.vouchingEpoch === null
      ? undefined
      : keys.trusted.get(keys.vouchingEpoch);
  if (keys.vouchingEpoch === null || !dek)
    throw new Error("this device has no confirmed key for the team");
  return { keyEpoch: keys.vouchingEpoch, dek };
}

/** Vouch for a member's key, to whoever else has the team's key. */
export function proveMember(
  scopeId: string,
  keys: TeamKeys,
  member: TeamMember,
): Uint8Array {
  const { keyEpoch, dek } = vouching(keys);
  return memberProof("team", dek, scopeId, keyEpoch, member);
}

/** Confirm a member if someone with the team's key vouched for them. */
export function confirmVouched(
  scopeId: string,
  keys: TeamKeys,
  member: TeamMember,
  proof: Uint8Array,
): boolean {
  if (!proofMatches(proveMember(scopeId, keys, member), proof)) return false;
  confirmKey(scopeId, member.userId, member.publicKey);
  return true;
}

// ---------------------------------------------------------------------------
// Invite links. A link holds the secret half of a one-time keypair. The server stores a
// scope_keys row for its public half (`eph:…`), which holds one of these:
//  - the secret, sealed under the team's key, so that any admin's device can take in the
//    invitee. The link itself opens nothing that is stored on the server;
//  - for an offline invite: the team's keys, wrapped to the link. The invitee needs no
//    admin to be around, but whoever gets hold of the link can read the team's data.
// ---------------------------------------------------------------------------

const INVITE_DAYS = 14; // as pending_invites on the server
const inviteKv = (scopeId: string): string => `sync.teamInvite.${scopeId}`;

const keypairOf = (secretKey: Uint8Array): Keypair => ({
  secretKey,
  publicKey: identityPublicKey(secretKey),
});

/** The synthetic scope_keys member id of an invite. */
export function inviteMemberId(invite: Keypair): string {
  return `eph:${Buffer.from(invite.publicKey).toString("base64")}`;
}

const inviteAad = (scopeId: string, memberId: string): Uint8Array =>
  buildAad(scopeId, "scope_keys", "invite", memberId);

/** Admin side: a new invite, and what to store for it on the server. */
export async function makeInvite(
  scopeId: string,
  keys: TeamKeys,
  opts: { offline: boolean },
): Promise<{ invite: Keypair; wrap: TeamKeyWrap }> {
  const { keyEpoch, dek } = vouching(keys);
  const invite = generateIdentityKeypair();
  const userId = inviteMemberId(invite);
  if (opts.offline)
    // Made WITH the link's own secret, so the invitee can tell that it is the link maker's.
    return {
      invite,
      wrap: await wrapCurrentTeamKeys(
        scopeId,
        keys,
        { userId, publicKey: invite.publicKey },
        invite,
      ),
    };
  const plain = Buffer.alloc(40);
  plain.set(invite.secretKey);
  plain.writeDoubleBE(Date.now(), 32);
  return {
    invite,
    wrap: {
      userId,
      wrappedDek: seal(dek, plain, inviteAad(scopeId, userId), { keyEpoch }),
    },
  };
}

/** Invitee side: prove with the link's secret which key is ours. */
export function answerInvite(
  scopeId: string,
  selfUserId: string,
  secretKey: Uint8Array,
  keyEpoch: number,
): Uint8Array {
  // Keep it until the team's keys have come (loadTeamKeys).
  setKV(inviteKv(scopeId), Buffer.from(secretKey).toString("base64"));
  return memberProof("invite", secretKey, scopeId, keyEpoch, {
    userId: selfUserId,
    publicKey: getAccountIdentity().publicKey,
  });
}

function pendingInvite(scopeId: string): Keypair | null {
  const secret = getKV(inviteKv(scopeId));
  return secret
    ? keypairOf(new Uint8Array(Buffer.from(secret, "base64")))
    : null;
}

/** Whether we answered an invite and the team's keys haven't come yet. */
export function awaitsInviteKeys(scopeId: string): boolean {
  return getKV(inviteKv(scopeId)) !== null;
}

/**
 * Admin side: the invite that a member answered, to wrap the team's keys with. Null if the
 * answer was not made with the link's secret, or the link is too old. A link made under an
 * earlier team key doesn't count either: someone who was removed may know its secret.
 */
export function checkInviteAnswer(
  scopeId: string,
  keys: TeamKeys,
  stored: TeamKeyWrap,
  member: TeamMember,
  proof: Uint8Array,
): Keypair | null {
  const { keyEpoch, dek } = vouching(keys);
  let plain: Buffer;
  try {
    plain = Buffer.from(
      open(dek, stored.wrappedDek, inviteAad(scopeId, stored.userId)),
    );
  } catch {
    return null;
  }
  const invite = keypairOf(new Uint8Array(plain.subarray(0, 32)));
  const age = Date.now() - plain.readDoubleBE(32);
  if (age > INVITE_DAYS * 24 * 60 * 60 * 1000) return null;
  const expected = memberProof(
    "invite",
    invite.secretKey,
    scopeId,
    keyEpoch,
    member,
  );
  return proofMatches(expected, proof) ? invite : null;
}

/** Invitee side of an offline invite: take the team's keys out with the link's secret. */
export async function keepInviteKeys(
  scopeId: string,
  selfUserId: string,
  secretKey: Uint8Array,
  wrapped: Uint8Array,
  keyEpoch: number,
): Promise<void> {
  const invite = keypairOf(secretKey);
  const keys = await unwrapTeamKeys(
    invite.secretKey,
    invite.publicKey,
    wrapped,
    wrapContext(scopeId, inviteMemberId(invite), keyEpoch),
  );
  await keepTeamKeys(scopeId, selfUserId, keys, keyEpoch);
}
