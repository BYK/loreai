/**
 * Local encryption key store (C-2, #825). Persists the per-user account identity
 * keypair and per-scope DEKs, and drives passphrase escrow (set / unlock). Built on
 * the pure primitives in ./keys + ./envelope.
 *
 * v1 model (personal):
 *  - ONE account identity keypair (X25519), stored LOCAL-ONLY in `account_identity`.
 *    The secret sits in the clear in the local db — which is already the plaintext
 *    store for conversations/knowledge, protected by the db file's 0600 mode.
 *    Encryption protects only what is pushed to the REMOTE.
 *  - Per-scope DEK (32 bytes), wrapped (HPKE) to the account public key, in
 *    `scope_keys`. The DEK plaintext is NEVER persisted — it is unwrapped on demand
 *    and cached in memory for the process.
 *  - Escrow: the account secret wrapped by an Argon2id(passphrase) KEK in
 *    `account_escrow`, so a fresh device recovers the SAME account key with the
 *    passphrase (C-3 syncs the escrow + scope_keys rows). A per-device keypair /
 *    QR-PAKE pairing is the client-only alternative deferred to C-5.
 *
 * Who may supply a key: the server stores the wraps, and a plain wrap can be made by
 * anyone who knows the member's public key, the server included. So in the PERSONAL scope
 * (scope == member) this device only SEALS under a DEK whose wrap proves that this
 * account's own identity key made it (wrapDekAuthenticated). Wraps without that proof,
 * which is all of them before it was added, still open what was sealed under them.
 *
 * HPKE wrap/unwrap are async (WebCrypto), so DEK operations are async; escrow
 * (Argon2id + XChaCha) is sync.
 */
import { db, withSyncApplying } from "../db";
import {
  DEFAULT_KDF_PARAMS,
  deriveKek,
  generateDek,
  generateIdentityKeypair,
  generateKdfSalt,
  identityPublicKey,
  isAuthenticatedWrap,
  type KdfParams,
  type Keypair,
  unwrapDek,
  unwrapDekAuthenticated,
  unwrapWithKek,
  type WrapContext,
  wrapDekAuthenticated,
  wrapDekForMember,
  wrapWithKek,
} from "./keys";

/**
 * Thrown when the account identity is not present locally but an escrow record IS —
 * i.e. a fresh device that must `unlockWithPassphrase` before it can encrypt/decrypt.
 * Callers (C-4) treat this as "encryption unavailable this session", never auto-create
 * a new identity (that key could not unwrap DEKs wrapped to the real account key).
 */
export class KeystoreLockedError extends Error {
  constructor() {
    super(
      "keystore is locked: an escrow record exists but no local identity — unlock first",
    );
    this.name = "KeystoreLockedError";
  }
}

/**
 * Thrown by getScopeKey(..., { mint: false }) when a scope has no wrapped DEK for this member
 * yet — a joining team member whose admin has not group-wrapped the scope's DEK to them. The
 * caller must DEFER (the DEK is unavailable this cycle), NEVER mint a fresh (divergent) key.
 */
export class ScopeKeyUnavailable extends Error {
  constructor(scopeId: string, memberUserId: string) {
    super(
      `no wrapped DEK for scope ${scopeId} member ${memberUserId} — awaiting an admin group-wrap`,
    );
    this.name = "ScopeKeyUnavailable";
  }
}

// Process-lifetime caches. Cleared by lock(); tests get a fresh db + call lock().
let identityCache: Keypair | null = null;
const dekCache = new Map<string, Uint8Array>();
// In-flight getScopeKey promises, keyed by scopeId (same key as dekCache). Dedups
// concurrent first-use calls for one scope so exactly ONE DEK is generated + stored —
// otherwise two racing callers each generate a DEK and the second write clobbers the
// first, permanently orphaning anything the losing caller encrypted.
const pendingScopeKey = new Map<string, Promise<Uint8Array>>();
// Bumped by lock()/installIdentity. An in-flight loadOrCreateScopeKey captures the
// epoch at start and only writes its result into dekCache if the epoch is unchanged —
// so a promise that was already resolving when lock() cleared the cache (or when the
// identity was swapped) can NEVER repopulate it with now-stale key material.
let keystoreEpoch = 0;

function toU8(v: unknown): Uint8Array {
  return new Uint8Array(v as Uint8Array);
}

/** Clear in-memory key material (identity + DEK cache). Also used to simulate a fresh process/device in tests. */
export function lock(): void {
  identityCache = null;
  dekCache.clear();
  pendingScopeKey.clear();
  keystoreEpoch++;
}

/** True if this device already holds the account identity locally. */
export function hasAccountIdentity(): boolean {
  if (identityCache) return true;
  return !!db().query("SELECT 1 FROM account_identity WHERE id = 1").get();
}

/** True if an escrow record exists (passphrase set, locally or pulled). */
export function hasEscrow(): boolean {
  return !!db().query("SELECT 1 FROM account_escrow WHERE id = 1").get();
}

/**
 * Whether wire encryption is active for this device (C-4). The sync engine gates
 * knowledge en/decryption on this:
 *  - "off"    — no escrow: encryption was never set up, so sync stays PLAINTEXT (v1
 *               default until C-4b wires the passphrase UX). We gate on ESCROW (not a
 *               bare identity) so we never encrypt with a non-recoverable, escrow-less
 *               auto-minted key — that data would be unrecoverable on any other device.
 *  - "locked" — escrow exists but the identity is not installed (a fresh device pulled
 *               the escrow via C-3 but hasn't unlocked with the passphrase): we can
 *               NEITHER encrypt nor decrypt, so the engine skips the knowledge table.
 *  - "on"     — identity present (original device, or a fresh device post-unlock):
 *               encrypt on push / decrypt on pull.
 */
export function encryptionState(): "off" | "locked" | "on" {
  if (!hasEscrow()) return "off";
  return hasAccountIdentity() ? "on" : "locked";
}

/**
 * The account identity keypair. Created on genuine first use (no identity AND no
 * escrow). If an escrow record exists but the identity is absent, this is a fresh
 * device that must unlock first — throws {@link KeystoreLockedError} rather than
 * minting a divergent key.
 */
export function getAccountIdentity(): Keypair {
  if (identityCache) return identityCache;
  const row = db()
    .query(
      "SELECT public_key AS pub, secret_key AS sec FROM account_identity WHERE id = 1",
    )
    .get() as { pub: unknown; sec: unknown } | undefined;
  if (row) {
    identityCache = { publicKey: toU8(row.pub), secretKey: toU8(row.sec) };
    return identityCache;
  }
  if (hasEscrow()) throw new KeystoreLockedError();
  const kp = generateIdentityKeypair();
  db()
    .query(
      "INSERT INTO account_identity (id, public_key, secret_key, created_at) VALUES (1, ?, ?, ?)",
    )
    .run(Buffer.from(kp.publicKey), Buffer.from(kp.secretKey), Date.now());
  identityCache = kp;
  return kp;
}

/** dekCache / pendingScopeKey are keyed by (scope, epoch): each rotation epoch has its OWN DEK. */
const dekKey = (scopeId: string, epoch: number): string =>
  `${scopeId}\x1f${epoch}`;

/** All rotation epochs this device holds a wrap for, for (scope, member), ascending. */
export function scopeKeyEpochs(
  scopeId: string,
  memberUserId: string = scopeId,
): number[] {
  return (
    db()
      .query(
        "SELECT key_epoch AS e FROM scope_keys WHERE scope_id = ? AND member_user_id = ? ORDER BY key_epoch",
      )
      .all(scopeId, memberUserId) as { e: number }[]
  ).map((r) => r.e);
}

/**
 * The scope's highest epoch this device holds a wrap for; 0 if it holds none yet. For the
 * personal scope this is NOT what to seal at, see {@link loadPersonalScopeKeys}.
 */
export function currentScopeEpoch(
  scopeId: string,
  memberUserId: string = scopeId,
): number {
  const eps = scopeKeyEpochs(scopeId, memberUserId);
  return eps.length ? eps[eps.length - 1] : 0;
}

/**
 * The DEK for a scope at a given epoch. Minted + wrapped to the account key on first use
 * (personal v1: `memberUserId` defaults to `scopeId`). Otherwise unwrapped from the stored
 * `scope_keys` row for that epoch. Cached in memory per (scope, epoch) — each rotation epoch has
 * its own DEK. `epoch` defaults to the scope's CURRENT (highest) epoch (what encrypt seals at);
 * decrypt passes the blob's pinned epoch to open past-rotation ciphertext.
 */
export function getScopeKey(
  scopeId: string,
  memberUserId: string = scopeId,
  opts?: { mint?: boolean; epoch?: number },
): Promise<Uint8Array> {
  if (
    opts?.epoch === undefined &&
    scopeId === memberUserId &&
    scopeKeyEpochs(scopeId).length > 0
  ) {
    return personalSealingKey(scopeId);
  }
  const epoch = opts?.epoch ?? currentScopeEpoch(scopeId, memberUserId);
  const ckey = dekKey(scopeId, epoch);
  const cached = dekCache.get(ckey);
  if (cached) return Promise.resolve(cached);
  const inflight = pendingScopeKey.get(ckey);
  if (inflight) return inflight;
  // mint defaults to true (the personal / DEK-originator path). A JOINING team member MUST
  // pass mint:false: the scope's DEK is minted once by its originator and wrapped to each
  // member — if a member without a wrap yet minted a FRESH DEK here it would diverge from the
  // scope's real key, making everyone's ciphertext mutually unreadable. mint:false instead
  // throws ScopeKeyUnavailable so the caller defers until an admin group-wraps the DEK to them.
  //
  // mint:false is a DIVERGENCE-SAFETY guard, NOT an access-control boundary. Access control is
  // enforced by RLS (a member reads only their own scope_keys row) + HPKE (an unwrap needs the
  // member's own secret). One device = one identity; a warm dekCache hit is proof THIS device's
  // user already legitimately unwrapped this per-scope DEK, so returning it (below) regardless
  // of memberUserId is correct — memberUserId only selects which wrap row to unwrap on a MISS,
  // and every member's wrap yields the same per-scope DEK. Never treat this flag as authz.
  const mint = opts?.mint ?? true;
  const p = loadOrCreateScopeKey(scopeId, memberUserId, epoch, mint).finally(
    () => {
      // Delete only if THIS promise is still the registered one — a lock()/installIdentity
      // may have cleared the map and a newer call may have registered its own promise.
      if (pendingScopeKey.get(ckey) === p) pendingScopeKey.delete(ckey);
    },
  );
  // Only the MINTING promise is shared as the in-flight one: it produces the scope DEK, so
  // every concurrent caller (mint:true OR a mint:false read racing it) may safely await it. A
  // mint:false read that will REJECT (no wrap yet) must NOT be registered — otherwise a
  // concurrent mint:true originator would receive that rejection via the shared slot and fail
  // to mint (keyed by (scope,epoch), not intent). An unregistered read still caches on success.
  if (mint) pendingScopeKey.set(ckey, p);
  return p;
}

/** Unwrap a stored wrap. An authenticated one opens only if this account made it. */
function openStoredWrap(
  id: Keypair,
  wrapped: Uint8Array,
  ctx: WrapContext,
): Promise<Uint8Array> {
  return isAuthenticatedWrap(wrapped)
    ? unwrapDekAuthenticated(id.secretKey, id.publicKey, wrapped, ctx)
    : unwrapDek(id.secretKey, wrapped);
}

/** Wrap a personal-scope DEK so that this account's other devices can tell we made it. */
function wrapPersonalScopeKey(
  id: Keypair,
  dek: Uint8Array,
  userId: string,
  keyEpoch: number,
): Promise<Uint8Array> {
  return wrapDekAuthenticated(id, id.publicKey, dek, {
    scopeId: userId,
    memberUserId: userId,
    keyEpoch,
  });
}

export interface PersonalScopeKeys {
  /** The epoch to seal at: the highest one this account made itself. Null if none. */
  sealingEpoch: number | null;
  /** Every epoch that opens, including ones we only read with. */
  deks: Map<number, Uint8Array>;
}

/**
 * All keys of the personal scope. Reads the stored wraps directly rather than through the
 * DEK cache, so the key we seal with is always the one whose origin was just checked.
 */
export async function loadPersonalScopeKeys(
  userId: string,
): Promise<PersonalScopeKeys> {
  const id = getAccountIdentity();
  const rows = db()
    .query(
      "SELECT wrapped_dek AS w, key_epoch AS e FROM scope_keys WHERE scope_id = ? AND member_user_id = ? ORDER BY key_epoch",
    )
    .all(userId, userId) as { w: unknown; e: number }[];
  const deks = new Map<number, Uint8Array>();
  let sealingEpoch: number | null = null;
  for (const row of rows) {
    const wrapped = toU8(row.w);
    try {
      const dek = await openStoredWrap(id, wrapped, {
        scopeId: userId,
        memberUserId: userId,
        keyEpoch: row.e,
      });
      deks.set(row.e, dek);
      if (isAuthenticatedWrap(wrapped)) sealingEpoch = row.e;
    } catch {
      // One bad wrap must not take the others down with it.
    }
  }
  return { sealingEpoch, deks };
}

async function personalSealingKey(userId: string): Promise<Uint8Array> {
  const { sealingEpoch, deks } = await loadPersonalScopeKeys(userId);
  const dek = sealingEpoch === null ? undefined : deks.get(sealingEpoch);
  if (!dek) throw new ScopeKeyUnavailable(userId, userId);
  return dek;
}

/**
 * Make a fresh personal-scope key for `keyEpoch`, wrapped but NOT stored. The sync engine
 * stores it once the server has accepted it, so two devices never seal under different
 * keys for the same epoch.
 */
export async function preparePersonalScopeKey(
  userId: string,
  keyEpoch: number,
): Promise<Uint8Array> {
  return wrapPersonalScopeKey(
    getAccountIdentity(),
    generateDek(),
    userId,
    keyEpoch,
  );
}

/**
 * Whether a pulled wrap may be stored. Once this device holds a personal key it can prove
 * is its own, only another such key may take its place.
 */
export async function acceptsRemoteScopeKey(
  scopeId: string,
  memberUserId: string,
  keyEpoch: number,
  wrapped: Uint8Array,
): Promise<boolean> {
  if (!holdsOwnScopeKey(scopeId, memberUserId, keyEpoch)) return true;
  if (!isAuthenticatedWrap(wrapped) || !hasAccountIdentity()) return false;
  try {
    await openStoredWrap(getAccountIdentity(), wrapped, {
      scopeId,
      memberUserId,
      keyEpoch,
    });
    return true;
  } catch {
    return false;
  }
}

/** True if this device holds an authenticated personal wrap for that epoch. */
export function holdsOwnScopeKey(
  scopeId: string,
  memberUserId: string,
  keyEpoch: number,
): boolean {
  if (scopeId !== memberUserId) return false;
  const row = db()
    .query(
      "SELECT wrapped_dek AS w FROM scope_keys WHERE scope_id = ? AND member_user_id = ? AND key_epoch = ?",
    )
    .get(scopeId, memberUserId, keyEpoch) as { w: unknown } | undefined;
  return !!row && isAuthenticatedWrap(toU8(row.w));
}

/**
 * Signs that a personal key was exposed by a version that did not check where keys come
 * from: `sharedWith` lists other accounts this device wrapped the personal key to, and
 * `foreignEpochs` the epochs whose key was not made by this account. Lore itself never
 * did either: personal keys were only ever made at epoch 0.
 */
export function personalKeyWarnings(userId: string): {
  sharedWith: string[];
  foreignEpochs: number[];
} {
  const rows = db()
    .query(
      "SELECT member_user_id AS m, key_epoch AS e, wrapped_dek AS w FROM scope_keys WHERE scope_id = ? ORDER BY member_user_id, key_epoch",
    )
    .all(userId) as { m: string; e: number; w: unknown }[];
  return {
    sharedWith: [
      ...new Set(rows.filter((r) => r.m !== userId).map((r) => r.m)),
    ],
    foreignEpochs: rows
      .filter(
        (r) => r.m === userId && r.e > 0 && !isAuthenticatedWrap(toU8(r.w)),
      )
      .map((r) => r.e),
  };
}

function assertShareable(scopeId: string, selfUserId: string): void {
  if (scopeId === selfUserId) {
    throw new Error("the personal encryption key is never shared");
  }
}

async function loadOrCreateScopeKey(
  scopeId: string,
  memberUserId: string,
  epoch: number,
  mint: boolean,
): Promise<Uint8Array> {
  const kEpoch = keystoreEpoch;
  const id = getAccountIdentity();
  const ctx: WrapContext = { scopeId, memberUserId, keyEpoch: epoch };
  // Only persist into the shared cache if no lock()/identity-swap happened while we
  // were awaiting — otherwise a stale key would leak back in after invalidation. The
  // caller that requested this DEK still receives it (it asked before the reset).
  const cache = (dek: Uint8Array): void => {
    if (keystoreEpoch === kEpoch) dekCache.set(dekKey(scopeId, epoch), dek);
  };
  const row = db()
    .query(
      "SELECT wrapped_dek AS w FROM scope_keys WHERE scope_id = ? AND member_user_id = ? AND key_epoch = ?",
    )
    .get(scopeId, memberUserId, epoch) as { w: unknown } | undefined;
  if (row) {
    const dek = await openStoredWrap(id, toU8(row.w), ctx);
    cache(dek);
    return dek;
  }
  // No wrap for this epoch. NEVER mint a ROTATED epoch (rotateScopeKey creates those) and never
  // mint when the caller forbade it (a joining member awaiting a group-wrap). Only the DEK
  // ORIGINATOR mints — always at epoch 0.
  if (!mint || epoch !== 0) {
    throw new ScopeKeyUnavailable(scopeId, memberUserId);
  }
  const dek = generateDek();
  const wrapped =
    scopeId === memberUserId
      ? await wrapPersonalScopeKey(id, dek, scopeId, epoch)
      : await wrapDekForMember(id.publicKey, dek);
  const now = Date.now();
  // ON CONFLICT DO NOTHING: if an epoch-0 row already exists — a concurrent writer won the race —
  // keep theirs and never clobber. Read the persisted row back and unwrap THAT so every caller
  // converges on the one stored DEK; a lost insert can never leave earlier ciphertext unopenable.
  db()
    .query(
      `INSERT INTO scope_keys
         (scope_id, member_user_id, wrapped_dek, key_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT(scope_id, member_user_id, key_epoch) DO NOTHING`,
    )
    .run(scopeId, memberUserId, Buffer.from(wrapped), now, now);
  const stored = db()
    .query(
      "SELECT wrapped_dek AS w FROM scope_keys WHERE scope_id = ? AND member_user_id = ? AND key_epoch = 0",
    )
    .get(scopeId, memberUserId) as { w: unknown };
  const finalDek = await openStoredWrap(id, toU8(stored.w), ctx);
  cache(finalDek);
  return finalDek;
}

/**
 * Store/replace a wrapped DEK row (used by C-3 pull to apply a peer/other-device's
 * scope_keys row). Invalidates the in-memory DEK cache for that scope so the next
 * getScopeKey unwraps the applied value.
 */
export function putWrappedScopeKey(
  scopeId: string,
  memberUserId: string,
  wrappedDek: Uint8Array,
  keyEpoch: number,
  updatedAt: number,
): void {
  const now = Date.now();
  db()
    .query(
      `INSERT INTO scope_keys
         (scope_id, member_user_id, wrapped_dek, key_epoch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, member_user_id, key_epoch) DO UPDATE SET
         wrapped_dek = excluded.wrapped_dek,
         key_epoch = excluded.key_epoch,
         updated_at = excluded.updated_at`,
    )
    .run(
      scopeId,
      memberUserId,
      Buffer.from(wrappedDek),
      keyEpoch,
      now,
      updatedAt,
    );
  // Invalidate only THIS epoch's cached DEK — a pulled canonical wrap may replace a device's
  // divergent local mint at the same epoch (lost first-write-wins race), so the next
  // getScopeKey for (scope, epoch) must re-unwrap the applied value. Other epochs are untouched.
  dekCache.delete(dekKey(scopeId, keyEpoch));
}

export interface PreparedScopeKeyRotation {
  dek: Uint8Array;
  wraps: { userId: string; wrappedDek: Uint8Array }[];
  keystoreEpoch: number;
}

export async function prepareScopeKeyRotation(
  members: { userId: string; publicKey: Uint8Array }[],
): Promise<PreparedScopeKeyRotation> {
  const capturedEpoch = keystoreEpoch;
  const dek = generateDek();
  const wraps = await Promise.all(
    members.map(async (member) => ({
      userId: member.userId,
      wrappedDek: await wrapDekForMember(member.publicKey, dek),
    })),
  );
  return { dek, wraps, keystoreEpoch: capturedEpoch };
}

export function persistScopeKeyRotation(
  scopeId: string,
  newEpoch: number,
  rotation: PreparedScopeKeyRotation,
): void {
  const now = Date.now();
  for (const wrap of rotation.wraps) {
    putWrappedScopeKey(scopeId, wrap.userId, wrap.wrappedDek, newEpoch, now);
  }
  if (keystoreEpoch === rotation.keystoreEpoch) {
    dekCache.set(dekKey(scopeId, newEpoch), rotation.dek);
  }
}

/**
 * Rotate the scope's DEK (E-4c-3): mint a FRESH DEK and wrap it to EACH remaining member at
 * `newEpoch`, INSERTing new rows while OLD-epoch rows are retained (so past blobs stay
 * decryptable). New content seals at `newEpoch` once it is the highest local epoch. `newEpoch`
 * MUST be allocated server-atomically by the `remove_scope_member_rotating` RPC so concurrent
 * member removals never mint the same epoch with divergent DEKs. `members` MUST include the caller
 * (self) with their own public key, or the rotator locks itself out of the new epoch. Members +
 * their identity public keys are supplied by the caller (CLI/registry).
 */
export async function rotateScopeKey(
  scopeId: string,
  newEpoch: number,
  members: { userId: string; publicKey: Uint8Array }[],
): Promise<void> {
  const rotation = await prepareScopeKeyRotation(members);
  persistScopeKeyRotation(scopeId, newEpoch, rotation);
}

/**
 * Group-wrap: an ADMIN wraps a scope's DEK to another member's identity public key and stores
 * the `scope_keys(scope, member)` row locally (the sync engine pushes it to the remote so the
 * member's device can pull + unwrap it). `selfUserId` is the caller, whose own self-wrap holds
 * the scope DEK. HPKE: only `memberPublicKey` is needed — the member unwraps with their secret.
 *
 * FAIL-CLOSED: the self-lookup is `mint:false`. The caller must ALREADY hold the scope DEK
 * (throws ScopeKeyUnavailable otherwise) — this primitive NEVER originates a key. That closes a
 * fork hazard: an admin-by-role who does not yet hold their own wrap (e.g. the window between
 * add_scope_member(...,'admin') and their wrap arriving) must not mint a FRESH divergent DEK and
 * then propagate it. Origination is a separate, explicit step (the DEK originator mints via the
 * normal content-encrypt path / getScopeKey(scope) before wrapping to anyone).
 *
 * The wrap is sealed at the scope's CURRENT epoch (read from the caller's own row), so this
 * stays correct once rotation (E-4c-3) bumps epochs. IDEMPOTENT: skips the write if the member
 * already holds a wrap at this epoch or newer — HPKE is non-deterministic, so re-wrapping would
 * emit different ciphertext that the remote first-write-wins guard (0012) rejects as poison.
 */
export async function wrapScopeKeyForMember(
  scopeId: string,
  selfUserId: string,
  memberUserId: string,
  memberPublicKey: Uint8Array,
): Promise<void> {
  assertShareable(scopeId, selfUserId);
  const dek = await getScopeKey(scopeId, selfUserId, { mint: false });
  const epochOf = (member: string): number | undefined =>
    (
      db()
        .query(
          "SELECT key_epoch AS e FROM scope_keys WHERE scope_id = ? AND member_user_id = ? ORDER BY key_epoch DESC LIMIT 1",
        )
        .get(scopeId, member) as { e: number } | undefined
    )?.e;
  const epoch = epochOf(selfUserId) ?? 0;
  const existing = epochOf(memberUserId);
  if (existing !== undefined && existing >= epoch) return; // already wrapped at ≥ this epoch
  const wrapped = await wrapDekForMember(memberPublicKey, dek);
  putWrappedScopeKey(scopeId, memberUserId, wrapped, epoch, Date.now());
}

/** The synthetic scope_keys member id for an ephemeral-invite wrap (E-5-c-2 offline). Keyed by the
 * ephemeral PUBLIC key (base64), which is public and known to the accepting invitee (returned as
 * `eph_pub` by accept_scope_invite), so the invitee can locate the row to unwrap. */
export function ephemeralMemberId(ephPubB64: string): string {
  return `eph:${ephPubB64}`;
}

/**
 * OFFLINE INVITE (E-5-c-2, admin side): wrap the scope's CURRENT DEK to a caller-supplied ephemeral
 * PUBLIC key and store it as a synthetic `scope_keys` row (member `eph:<pub>`) at the current epoch.
 * The wrap row rides the normal push. The ephemeral keypair is generated by the CALLER (so it can
 * record eph_pub with the invite RPC and hold the secret for the token) and this is invoked only
 * AFTER the invite token exists — so a failed create_scope_invite never leaves an orphaned eph row.
 * The ephemeral SECRET NEVER touches this function or the server.
 *
 * Fail-closed: uses `getScopeKey(..., mint:false)` — the caller must already hold the DEK. Security:
 * the stored row is only the DEK wrapped to the eph PUBLIC key, unreadable without the secret. On
 * accept the invitee RETIRES this wrap (deletes it both sides), so the token secret has nothing left
 * to unwrap. A leaked token is only exploitable by an existing scope member (eph reads are
 * is_member-gated) — who already holds the DEK — so it grants no net capability; combined with
 * single-use + short expiry that is the accepted residual (no rotation, which is an admin-only team
 * action the editor/viewer invitee cannot perform).
 */
export async function mintEphemeralInviteWrap(
  scopeId: string,
  selfUserId: string,
  ephKeypair: { publicKey: Uint8Array },
): Promise<void> {
  assertShareable(scopeId, selfUserId);
  const dek = await getScopeKey(scopeId, selfUserId, { mint: false });
  const epoch = currentScopeEpoch(scopeId, selfUserId);
  const wrapped = await wrapDekForMember(ephKeypair.publicKey, dek);
  const ephPubB64 = Buffer.from(ephKeypair.publicKey).toString("base64");
  putWrappedScopeKey(
    scopeId,
    ephemeralMemberId(ephPubB64),
    wrapped,
    epoch,
    Date.now(),
  );
}

/**
 * OFFLINE INVITE (E-5-c-2, invitee side): unwrap the scope DEK from the ephemeral-invite wrap using
 * the token's ephemeral SECRET, then re-wrap it to THIS device's own identity at the wrap's epoch
 * so the invitee holds a normal self-wrap. Reads the `eph:<ephPub>` row that the accept-side pull
 * delivered locally. Throws if the row is absent (pull hasn't landed) or the secret is wrong (HPKE
 * auth failure). Does NOT rotate — the caller instead RETIRES (deletes) the ephemeral wrap so the
 * token secret can never unwrap it again (rotation is an admin-only team action; deleting the spent
 * single-use wrap is the correct retirement for an editor/viewer invitee).
 */
export async function adoptEphemeralInviteWrap(
  scopeId: string,
  selfUserId: string,
  ephPubB64: string,
  ephSecret: Uint8Array,
): Promise<void> {
  const row = db()
    .query(
      "SELECT wrapped_dek AS w, key_epoch AS e FROM scope_keys WHERE scope_id = ? AND member_user_id = ? ORDER BY key_epoch DESC LIMIT 1",
    )
    .get(scopeId, ephemeralMemberId(ephPubB64)) as
    | { w: unknown; e: number }
    | undefined;
  if (!row) throw new Error("ephemeral invite wrap not found for scope");
  const dek = await unwrapDek(ephSecret, toU8(row.w)); // HPKE auth fails on a wrong/tampered secret
  const id = getAccountIdentity();
  const selfWrap = await wrapDekForMember(id.publicKey, dek);
  // Capture-suppressed: scope_keys_insert is admin-only, so an editor/viewer invitee cannot push
  // their own wrap — this row is LOCAL-ONLY (the admin's reconcile writes the remote copy). Leaving
  // it un-suppressed would enqueue an outbox row that fails RLS on push and wedges the cursor.
  withSyncApplying(() =>
    putWrappedScopeKey(scopeId, selfUserId, selfWrap, row.e, Date.now()),
  );
}

/** Delete the local `eph:<pub>` scope_keys row after it has been adopted, under capture-suppression
 * (no outbox DELETE — a non-admin invitee can't push a scope_keys delete; the remote row is retired
 * via the `retire_ephemeral_invite` RPC instead). Idempotent. */
export function deleteEphemeralInviteWrap(
  scopeId: string,
  ephPubB64: string,
): void {
  withSyncApplying(() =>
    db()
      .query("DELETE FROM scope_keys WHERE scope_id = ? AND member_user_id = ?")
      .run(scopeId, ephemeralMemberId(ephPubB64)),
  );
}

export interface EscrowRecord {
  wrappedSecret: Uint8Array;
  kdfSalt: Uint8Array;
  kdfParams: KdfParams;
  recoveryWrapped: Uint8Array | null;
  recoverySalt: Uint8Array | null;
  keyEpoch: number;
  updatedAt: number;
}

/**
 * Set (or change) the encryption passphrase: wrap the account secret under an
 * Argon2id(passphrase) KEK for escrow. Optionally also wrap it under a recovery code
 * (a second, independent unlock path). Requires the identity to be present/unlocked.
 */
export function setPassphrase(
  passphrase: string,
  opts: { recoveryCode?: string; params?: KdfParams } = {},
): void {
  const id = getAccountIdentity();
  const params = opts.params ?? DEFAULT_KDF_PARAMS;
  const salt = generateKdfSalt();
  const wrapped = wrapWithKek(
    deriveKek(passphrase, salt, params),
    id.secretKey,
  );
  let recoveryWrapped: Buffer | null = null;
  let recoverySalt: Buffer | null = null;
  if (opts.recoveryCode) {
    const rsalt = generateKdfSalt();
    recoveryWrapped = Buffer.from(
      wrapWithKek(deriveKek(opts.recoveryCode, rsalt, params), id.secretKey),
    );
    recoverySalt = Buffer.from(rsalt);
  }
  // Recovery carries its own kdf params so a later passphrase change under different
  // params cannot invalidate a preserved recovery wrapping.
  const rT = opts.recoveryCode ? params.t : null;
  const rM = opts.recoveryCode ? params.m : null;
  const rP = opts.recoveryCode ? params.p : null;
  const now = Date.now();
  db()
    .query(
      `INSERT INTO account_escrow
         (id, wrapped_secret, kdf_salt, kdf_t, kdf_m, kdf_p,
          recovery_wrapped, recovery_salt, recovery_kdf_t, recovery_kdf_m, recovery_kdf_p,
          key_epoch, created_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         wrapped_secret = excluded.wrapped_secret,
         kdf_salt = excluded.kdf_salt, kdf_t = excluded.kdf_t, kdf_m = excluded.kdf_m, kdf_p = excluded.kdf_p,
         -- A passphrase change does NOT change the identity secret, so an existing
         -- recovery wrapping (+ its own kdf params) stays valid. Preserve it unless a
         -- NEW recovery code is supplied (COALESCE keeps the old value when excluded.*
         -- is NULL) — never silently destroy the user's only passphrase-loss path.
         recovery_wrapped = COALESCE(excluded.recovery_wrapped, account_escrow.recovery_wrapped),
         recovery_salt = COALESCE(excluded.recovery_salt, account_escrow.recovery_salt),
         recovery_kdf_t = COALESCE(excluded.recovery_kdf_t, account_escrow.recovery_kdf_t),
         recovery_kdf_m = COALESCE(excluded.recovery_kdf_m, account_escrow.recovery_kdf_m),
         recovery_kdf_p = COALESCE(excluded.recovery_kdf_p, account_escrow.recovery_kdf_p),
         updated_at = excluded.updated_at`,
    )
    .run(
      Buffer.from(wrapped),
      Buffer.from(salt),
      params.t,
      params.m,
      params.p,
      recoveryWrapped,
      recoverySalt,
      rT,
      rM,
      rP,
      now,
      now,
    );
}

function installIdentity(secretKey: Uint8Array): void {
  const publicKey = identityPublicKey(secretKey);
  db()
    .query(
      `INSERT INTO account_identity (id, public_key, secret_key, created_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET public_key = excluded.public_key, secret_key = excluded.secret_key`,
    )
    .run(Buffer.from(publicKey), Buffer.from(secretKey), Date.now());
  identityCache = { publicKey, secretKey };
  // Swapping the identity invalidates all cached + in-flight DEKs (they may have been
  // unwrapped under the previous identity). Bump the epoch so any in-flight
  // loadOrCreateScopeKey cannot write a stale DEK back into the cache after the swap.
  dekCache.clear();
  pendingScopeKey.clear();
  keystoreEpoch++;
}

function unlockWith(
  passphrase: string,
  wrappedCol: "wrapped_secret" | "recovery_wrapped",
  saltCol: "kdf_salt" | "recovery_salt",
  tCol: "kdf_t" | "recovery_kdf_t",
  mCol: "kdf_m" | "recovery_kdf_m",
  pCol: "kdf_p" | "recovery_kdf_p",
): boolean {
  const row = db()
    .query(
      `SELECT ${wrappedCol} AS w, ${saltCol} AS salt, ${tCol} AS t, ${mCol} AS m, ${pCol} AS p FROM account_escrow WHERE id = 1`,
    )
    .get() as
    | {
        w: unknown;
        salt: unknown;
        t: number | null;
        m: number | null;
        p: number | null;
      }
    | undefined;
  if (!row) throw new Error("keystore: no escrow record to unlock");
  // this unlock path was not configured (e.g. no recovery code) → all its cols NULL
  if (
    row.w == null ||
    row.salt == null ||
    row.t == null ||
    row.m == null ||
    row.p == null
  ) {
    return false;
  }
  const kek = deriveKek(passphrase, toU8(row.salt), {
    t: row.t,
    m: row.m,
    p: row.p,
  });
  let secret: Uint8Array;
  try {
    secret = unwrapWithKek(kek, toU8(row.w));
  } catch {
    return false; // wrong passphrase/recovery code → AEAD tag mismatch
  }
  installIdentity(secret);
  return true;
}

/**
 * Recover the account identity from escrow with the passphrase (the fresh-device
 * path). Returns false on a wrong passphrase; throws if there is no escrow record.
 */
export function unlockWithPassphrase(passphrase: string): boolean {
  return unlockWith(
    passphrase,
    "wrapped_secret",
    "kdf_salt",
    "kdf_t",
    "kdf_m",
    "kdf_p",
  );
}

/** Recover the account identity via the recovery code, if one was configured. */
export function unlockWithRecoveryCode(recoveryCode: string): boolean {
  return unlockWith(
    recoveryCode,
    "recovery_wrapped",
    "recovery_salt",
    "recovery_kdf_t",
    "recovery_kdf_m",
    "recovery_kdf_p",
  );
}
