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
 *    `scope_keys`. The DEK plaintext is NEVER persisted — it is unwrapped on demand.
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
 * Teams follow the same idea with their teammates' keys, see ./team-keys.
 *
 * HPKE wrap/unwrap are async (WebCrypto), so DEK operations are async; escrow
 * (Argon2id + XChaCha) is sync.
 */
import { db } from "../db";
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

/** Thrown when there is no key this device may seal with. */
export class ScopeKeyUnavailable extends Error {
  constructor(scopeId: string) {
    super(`no usable encryption key for ${scopeId}`);
    this.name = "ScopeKeyUnavailable";
  }
}

// Process-lifetime caches. Cleared by lock(); tests get a fresh db + call lock().
let identityCache: Keypair | null = null;
// In-flight getScopeKey promises, keyed by user id. Dedups concurrent first-use calls so
// exactly ONE key is generated and stored.
const pendingScopeKey = new Map<string, Promise<Uint8Array>>();

function toU8(v: unknown): Uint8Array {
  return new Uint8Array(v as Uint8Array);
}

/** Clear in-memory key material. Also used to simulate a fresh process/device in tests. */
export function lock(): void {
  identityCache = null;
  pendingScopeKey.clear();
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
 * The key to seal personal data with. Minted and wrapped to the account key on first use,
 * otherwise unwrapped from the stored `scope_keys` row. Teams have their own rules, see
 * ./team-keys.
 */
export function getScopeKey(userId: string): Promise<Uint8Array> {
  if (scopeKeyEpochs(userId).length > 0) return personalSealingKey(userId);
  // Shared by concurrent callers, so that exactly one key is minted.
  const inflight = pendingScopeKey.get(userId);
  if (inflight) return inflight;
  const p = createPersonalScopeKey(userId).finally(() => {
    // lock()/installIdentity may have cleared the map, and a newer call registered its own.
    if (pendingScopeKey.get(userId) === p) pendingScopeKey.delete(userId);
  });
  pendingScopeKey.set(userId, p);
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
  if (!dek) throw new ScopeKeyUnavailable(userId);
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
 * is its own, only another such key may take its place. (Teams: see acceptsRemoteTeamKeys.)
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

async function createPersonalScopeKey(userId: string): Promise<Uint8Array> {
  const wrapped = await preparePersonalScopeKey(userId, 0);
  const now = Date.now();
  // A concurrent writer's row wins; read back whichever was stored.
  db()
    .query(
      `INSERT INTO scope_keys
         (scope_id, member_user_id, wrapped_dek, key_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT(scope_id, member_user_id, key_epoch) DO NOTHING`,
    )
    .run(userId, userId, Buffer.from(wrapped), now, now);
  return personalSealingKey(userId);
}

/**
 * Store/replace a wrapped DEK row (used by C-3 pull to apply a peer/other-device's
 * scope_keys row).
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
  pendingScopeKey.clear();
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
