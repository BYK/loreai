/**
 * Sealed records and sealed keys, as fixed in contracts/sealed-record.md. Change that file
 * and its examples first. Nothing uses this yet: today's sync seals single columns.
 *
 * A record is signed by whoever wrote it, then sealed with the key of its scope and thread.
 * Both steps cover the record's place, so it can't be passed off as another one.
 */
import {
  constants,
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  publicEncrypt,
  sign,
  verify,
} from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { buildAad, open, seal } from "./envelope";
import type { Keypair, WrapContext } from "./keys";

/** Where a record belongs. The server sees all of this and can change none of it. */
export interface Place {
  scope: string;
  /** Empty for records that belong to no thread. */
  thread: string;
  kind: string;
  id: string;
  /** Counts from 1. */
  revision: number;
}

export interface SignedBody {
  /** Whose signature it is. The caller checks that this key belongs to a member. */
  signer: Uint8Array;
  /** Empty when the record was deleted. */
  body: Uint8Array;
}

const BLOCK_VERSION = 1;
const KEY_LEN = 32;
const SIGNATURE_LEN = 64;
const BLOCK_HEADER_LEN = 1 + KEY_LEN + SIGNATURE_LEN;
/** 1 MiB once it is base64, which is what the server takes. */
export const MAX_SEALED_BYTES = 768 * 1024;

const WRAP_MEMBER = 2;
const WRAP_KEY_SERVICE = 4;

const join = (...parts: Uint8Array[]): Uint8Array =>
  new Uint8Array(Buffer.concat(parts));

const b64url = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64url");

function uint32(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff)
    throw new Error("must be a uint32");
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

function derive(secret: Uint8Array, info: Uint8Array): Uint8Array {
  if (secret.length !== KEY_LEN) throw new Error("key must be 32 bytes");
  return new Uint8Array(
    hkdfSync("sha256", secret, new Uint8Array(), info, KEY_LEN),
  );
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

/** The Ed25519 keypair that belongs to an account's secret key. */
export function signingKeypair(accountSecret: Uint8Array): Keypair {
  const secretKey = derive(accountSecret, buildAad("lore-signing-key-v1"));
  return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

function signBytes(signer: Keypair, bytes: Uint8Array): Uint8Array {
  const key = createPrivateKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      d: b64url(signer.secretKey),
      x: b64url(signer.publicKey),
    },
    format: "jwk",
  });
  return new Uint8Array(sign(null, bytes, key));
}

function verifyBytes(
  publicKey: Uint8Array,
  bytes: Uint8Array,
  signature: Uint8Array,
): boolean {
  // node:crypto, because it checks ten times as fast as noble does.
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: b64url(publicKey) },
    format: "jwk",
  });
  return verify(null, bytes, key, signature);
}

const placeParts = (p: Place): Array<Uint8Array | string> => [
  p.scope,
  p.thread,
  p.kind,
  p.id,
  uint32(p.revision),
];

const signedBytes = (place: Place, body: Uint8Array): Uint8Array =>
  buildAad("lore-signature-v1", ...placeParts(place), body);

/** A signed block. Company key lists are stored like this, everything else is also sealed. */
export function signBlock(
  place: Place,
  signer: Keypair,
  body: Uint8Array,
): Uint8Array {
  if (place.revision < 1) throw new Error("revisions count from 1");
  return join(
    Uint8Array.of(BLOCK_VERSION),
    signer.publicKey,
    signBytes(signer, signedBytes(place, body)),
    body,
  );
}

/** Throws unless the key named in the block signed it, for exactly this place. */
export function openBlock(place: Place, block: Uint8Array): SignedBody {
  if (block.length < BLOCK_HEADER_LEN) throw new Error("record: too short");
  if (block[0] !== BLOCK_VERSION)
    throw new Error(`record: unknown version ${block[0]}`);
  const signer = new Uint8Array(block.subarray(1, 1 + KEY_LEN));
  const signature = block.subarray(1 + KEY_LEN, BLOCK_HEADER_LEN);
  const body = new Uint8Array(block.subarray(BLOCK_HEADER_LEN));
  if (!verifyBytes(signer, signedBytes(place, body), signature))
    throw new Error("record: the signature is wrong");
  return { signer, body };
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/**
 * The key that seals one thread's records, or those outside any thread. Someone who gets
 * only this key can read that thread and nothing else in the scope.
 */
export function recordKey(
  scopeKey: Uint8Array,
  scope: string,
  thread: string,
): Uint8Array {
  return derive(scopeKey, buildAad("lore-record-key-v1", scope, thread));
}

const recordAad = (place: Place): Uint8Array =>
  buildAad("lore-record-v1", ...placeParts(place));

/** `key` is the {@link recordKey} for the place, `keyVersion` that of the scope's key. */
export function sealRecord(
  key: Uint8Array,
  keyVersion: number,
  place: Place,
  signer: Keypair,
  body: Uint8Array,
): Uint8Array {
  const sealed = seal(key, signBlock(place, signer, body), recordAad(place), {
    keyEpoch: keyVersion,
  });
  if (sealed.length > MAX_SEALED_BYTES) throw new Error("record: too large");
  return sealed;
}

export function openRecord(
  key: Uint8Array,
  place: Place,
  sealed: Uint8Array,
): SignedBody {
  return openBlock(place, open(key, sealed, recordAad(place)));
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

const previousAad = (scope: string, version: number): Uint8Array =>
  buildAad("lore-previous-key-v1", scope, uint32(version));

/**
 * The key before `version`, sealed with the key of `version`. Whoever has the newest key can
 * follow these back to the first one.
 */
export function sealPreviousKey(
  key: Uint8Array,
  scope: string,
  version: number,
  previous: Uint8Array,
): Uint8Array {
  if (previous.length !== KEY_LEN) throw new Error("key must be 32 bytes");
  return seal(key, previous, previousAad(scope, version), {
    keyEpoch: version,
  });
}

export function openPreviousKey(
  key: Uint8Array,
  scope: string,
  version: number,
  sealed: Uint8Array,
): Uint8Array {
  const previous = open(key, sealed, previousAad(scope, version));
  if (previous.length !== KEY_LEN) throw new Error("key must be 32 bytes");
  return previous;
}

/**
 * Who a key is sealed for, when that is a company. `publicKey` is a raw X25519 key for
 * method 2 (crypto.wrapDekAuthenticated) and a DER SubjectPublicKeyInfo for method 4.
 */
export function companyRecipient(
  method: typeof WRAP_MEMBER | typeof WRAP_KEY_SERVICE,
  publicKey: Uint8Array,
): string {
  const digest = createHash("sha256")
    .update(Uint8Array.of(method))
    .update(publicKey)
    .digest("base64url");
  return `company:${digest}`;
}

const serviceWrapBytes = (ctx: WrapContext, sealed: Uint8Array): Uint8Array =>
  buildAad(
    "lore-service-wrap-v1",
    ctx.scopeId,
    ctx.memberUserId,
    uint32(ctx.keyEpoch),
    sealed,
  );

/**
 * Seal a scope's key for a company's key service. AWS, Azure and Google can all open
 * RSA-OAEP with SHA-256. It doesn't say who sealed it, so the maker signs it.
 */
export function wrapForKeyService(
  signer: Keypair,
  publicKeyDer: Uint8Array,
  key: Uint8Array,
  ctx: WrapContext,
): Uint8Array {
  if (key.length !== KEY_LEN) throw new Error("key must be 32 bytes");
  const rsa = createPublicKey({
    key: Buffer.from(publicKeyDer),
    format: "der",
    type: "spki",
  });
  if (
    rsa.asymmetricKeyType !== "rsa" ||
    (rsa.asymmetricKeyDetails?.modulusLength ?? 0) < 3072
  )
    throw new Error("key service: needs an RSA key of 3072 bits or more");
  const sealed = publicEncrypt(
    {
      key: rsa,
      oaepHash: "sha256",
      padding: constants.RSA_PKCS1_OAEP_PADDING,
    },
    key,
  );
  return join(
    Uint8Array.of(WRAP_KEY_SERVICE),
    signer.publicKey,
    signBytes(signer, serviceWrapBytes(ctx, sealed)),
    sealed,
  );
}

/**
 * Check a wrap made by {@link wrapForKeyService}, and get what the key service has to open.
 * Throws unless the holder of `signer` made it, for exactly this scope, company and version.
 */
export function checkServiceWrap(
  signer: Uint8Array,
  wrapped: Uint8Array,
  ctx: WrapContext,
): Uint8Array {
  if (wrapped[0] !== WRAP_KEY_SERVICE)
    throw new Error("wrapped key: not for a key service");
  const sealed = new Uint8Array(wrapped.subarray(BLOCK_HEADER_LEN));
  const signature = wrapped.subarray(1 + KEY_LEN, BLOCK_HEADER_LEN);
  if (!verifyBytes(signer, serviceWrapBytes(ctx, sealed), signature))
    throw new Error("wrapped key: does not prove who made it");
  return sealed;
}
