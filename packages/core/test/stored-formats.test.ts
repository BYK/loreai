/**
 * The examples in contracts/examples are frozen: Lore has to read them forever. If one of
 * these tests fails, the code is wrong, not the example. See contracts/README.md.
 */
import {
  constants,
  createPrivateKey,
  generateKeyPairSync,
  privateDecrypt,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { buildAad, open, parseHeader, seal } from "../src/crypto/envelope";
import {
  identityPublicKey,
  unwrapDekAuthenticated,
  wrapDekAuthenticated,
} from "../src/crypto/keys";
import {
  checkServiceWrap,
  companyRecipient,
  MAX_SEALED_BYTES,
  openBlock,
  openPreviousKey,
  openRecord,
  type Place,
  recordKey,
  sealPreviousKey,
  sealRecord,
  signBlock,
  signingKeypair,
  wrapForKeyService,
} from "../src/crypto/sealed-record";
import {
  entryOfLine,
  parseMessages,
  parseSessionRecord,
  recordId,
  threadOfSession,
} from "../src/session-record";

function example<T>(name: string): T {
  const url = new URL(
    `../../../contracts/examples/${name}.json`,
    import.meta.url,
  );
  return JSON.parse(readFileSync(url, "utf8")) as T;
}

const bytes = (hex: string): Uint8Array =>
  new Uint8Array(Buffer.from(hex, "hex"));
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

interface Person {
  account: string;
  secret: string;
  public: string;
  signing_public: string;
}
type People = Record<"ana" | "ben", Person>;
type Who = keyof People;

describe("session records", () => {
  const examples = example<{
    ids: {
      harness: string;
      session: string;
      line?: string;
      entry: string;
      id: string;
      thread: string;
    }[];
    accepted: { name: string; record: unknown }[];
    refused: { name: string; record: unknown }[];
  }>("session-records");

  test.each(examples.accepted)("accepts: $name", ({ record }) => {
    expect(parseSessionRecord(structuredClone(record))).toEqual(record);
  });

  test.each(examples.refused)("refuses: $name", ({ record }) => {
    expect(() => parseSessionRecord(record)).toThrow(/^session record: /);
  });

  test("refuses text that is not valid Unicode", () => {
    const record = structuredClone(examples.accepted[0].record) as {
      parts: { text: string }[];
    };
    record.parts[0].text = "\ud83e";
    expect(() => parseSessionRecord(record)).toThrow("text");
  });

  test.each(examples.ids)("IDs for $harness", (x) => {
    if (x.line !== undefined) expect(entryOfLine(x.line)).toBe(x.entry);
    expect(recordId(x.harness, x.session, x.entry)).toBe(x.id);
    expect(threadOfSession(x.harness, x.session)).toBe(x.thread);
  });
});

describe("sealed records", () => {
  interface Sealed {
    name: string;
    place: Place;
    key: string;
    sealed: string;
  }
  const examples = example<{
    people: People;
    keys: Record<string, { scope: string; version: number; key: string }>;
    opens: (Sealed & { record_key: string; signed_by: Who; body: string })[];
    refused: Sealed[];
    refused_as_messages: (Sealed & { signed_by: Who })[];
  }>("sealed-records");
  const keyFor = ({ place, key }: Sealed): Uint8Array =>
    recordKey(bytes(examples.keys[key].key), place.scope, place.thread);
  const signer = (who: Who) =>
    signingKeypair(bytes(examples.people[who].secret));

  test.each(examples.opens)("opens: $name", (x) => {
    expect(hex(keyFor(x))).toBe(x.record_key);
    expect(parseHeader(bytes(x.sealed)).keyEpoch).toBe(
      examples.keys[x.key].version,
    );
    const { signer: by, body } = openRecord(
      keyFor(x),
      x.place,
      bytes(x.sealed),
    );
    expect(hex(by)).toBe(examples.people[x.signed_by].signing_public);
    expect(body).toEqual(utf8(x.body));
    if (x.place.kind === "messages")
      parseMessages(x.place, { signer: by, body }, examples.people.ana.account);
  });

  // The nonce is random, so compare what is inside: it has to be the same to the byte.
  test.each(examples.opens)("still writes: $name", (x) => {
    const { place } = x;
    const aad = buildAad(
      "lore-record-v1",
      place.scope,
      place.thread,
      place.kind,
      place.id,
      new Uint8Array([0, 0, 0, place.revision]),
    );
    const { version } = examples.keys[x.key];
    const key = keyFor(x);
    const made = sealRecord(
      key,
      version,
      place,
      signer(x.signed_by),
      utf8(x.body),
    );
    expect(open(key, made, aad)).toEqual(open(key, bytes(x.sealed), aad));
    expect(parseHeader(made).meta).toEqual(parseHeader(bytes(x.sealed)).meta);
  });

  test.each(examples.refused)("refuses: $name", (x) => {
    expect(() => openRecord(keyFor(x), x.place, bytes(x.sealed))).toThrow();
  });

  test.each(examples.refused_as_messages)("refuses messages: $name", (x) => {
    const opened = openRecord(keyFor(x), x.place, bytes(x.sealed));
    const { account } = examples.people[x.signed_by];
    expect(() => parseMessages(x.place, opened, account)).toThrow(
      /belongs to another thread|names another sender/,
    );
  });

  test("the key of one thread opens no other thread", () => {
    const [x] = examples.opens;
    const scopeKey = bytes(examples.keys[x.key].key);
    const other = recordKey(scopeKey, x.place.scope, "another-thread");
    expect(() => openRecord(other, x.place, bytes(x.sealed))).toThrow();
    expect(() => openRecord(scopeKey, x.place, bytes(x.sealed))).toThrow();
  });

  test("refuses a block of an unknown version, and other kinds as messages", () => {
    const [{ place }] = examples.opens;
    const block = signBlock(place, signer("ana"), utf8('{"records":[]}'));
    const { account } = examples.people.ana;
    const opened = openBlock(place, block);
    expect(parseMessages(place, opened, account)).toEqual([]);
    expect(() =>
      parseMessages({ ...place, kind: "file" }, opened, account),
    ).toThrow("holds no messages");
    block[0] = 2;
    expect(() => openBlock(place, block)).toThrow("unknown version 2");
  });

  test("takes records up to the size that the server takes", () => {
    const [x] = examples.opens;
    const sealed = (size: number) =>
      sealRecord(keyFor(x), 1, x.place, signer("ana"), new Uint8Array(size));
    const overhead = sealed(0).length;
    expect(sealed(MAX_SEALED_BYTES - overhead).length).toBe(MAX_SEALED_BYTES);
    expect(() => sealed(MAX_SEALED_BYTES - overhead + 1)).toThrow("too large");
  });

  test("refuses revisions that don't fit their field", () => {
    const [{ place }] = examples.opens;
    const at = (revision: number) =>
      signBlock({ ...place, revision }, signer("ana"), utf8("x"));
    const newest = { ...place, revision: 0xffffffff };
    expect(openBlock(newest, at(newest.revision)).body).toEqual(utf8("x"));
    expect(() => at(0)).toThrow("count from 1");
    expect(() => at(1.5)).toThrow("must be a uint32");
    expect(() => at(2 ** 32)).toThrow("must be a uint32");
    expect(() =>
      openPreviousKey(new Uint8Array(32), "s", -1, new Uint8Array(0)),
    ).toThrow("must be a uint32");
  });

  test("refuses keys and blocks of the wrong size", () => {
    const [{ place }] = examples.opens;
    expect(() => recordKey(new Uint8Array(31), "s", "t")).toThrow("32 bytes");
    expect(() => signingKeypair(new Uint8Array(33))).toThrow("32 bytes");
    expect(() => openBlock(place, new Uint8Array([1]))).toThrow("too short");
    const block = signBlock(place, signer("ana"), new Uint8Array());
    expect(openBlock(place, block).body).toHaveLength(0);
  });
});

describe("sealed keys", () => {
  interface SealedKey {
    name: string;
    method: 2 | 4 | "previous";
    scope: string;
    version: number;
    recipient: string;
    made_by: Who;
    sealed: string;
  }
  const examples = example<{
    people: People;
    scope: string;
    keys: Record<string, string>;
    company: { id: string; secret: string; public: string; recipient: string };
    key_service: {
      private_pkcs8: string;
      public_spki: string;
      recipient: string;
    };
    company_card: {
      place: Place;
      signed_by: Who;
      body: string;
      block: string;
    };
    sealed: (SealedKey & { opens_to: string })[];
    refused: SealedKey[];
  }>("sealed-keys");

  /** Stands in for a company's key service, which never gives its key away. */
  const keyService = (sealed: Uint8Array): Uint8Array =>
    privateDecrypt(
      {
        key: createPrivateKey({
          key: Buffer.from(examples.key_service.private_pkcs8, "hex"),
          format: "der",
          type: "pkcs8",
        }),
        oaepHash: "sha256",
        padding: constants.RSA_PKCS1_OAEP_PADDING,
      },
      sealed,
    );

  async function openKey(x: SealedKey): Promise<Uint8Array> {
    const sealed = bytes(x.sealed);
    if (x.method === "previous")
      return openPreviousKey(
        bytes(examples.keys["2"]),
        x.scope,
        x.version,
        sealed,
      );
    const ctx = {
      scopeId: x.scope,
      memberUserId: x.recipient,
      keyEpoch: x.version,
    };
    const maker = examples.people[x.made_by];
    if (x.method === 4)
      return keyService(
        checkServiceWrap(bytes(maker.signing_public), sealed, ctx),
      );
    const secret = x.recipient.startsWith("company:")
      ? examples.company.secret
      : Object.values(examples.people).find((p) => p.account === x.recipient)
          ?.secret;
    return unwrapDekAuthenticated(
      bytes(secret ?? ""),
      bytes(maker.public),
      sealed,
      ctx,
    );
  }

  test.each(examples.sealed)("opens: $name", async (x) => {
    expect(hex(await openKey(x))).toBe(x.opens_to);
  });

  test.each(examples.refused)("refuses: $name", async (x) => {
    await expect(openKey(x)).rejects.toThrow();
  });

  test("refuses a key for a key service from anyone but the expected maker", () => {
    const { ana, ben } = examples.people;
    const { public_spki, recipient } = examples.key_service;
    const ctx = { scopeId: "s", memberUserId: recipient, keyEpoch: 1 };
    const wrapped = wrapForKeyService(
      signingKeypair(bytes(ben.secret)),
      bytes(public_spki),
      bytes(examples.keys["1"]),
      ctx,
    );
    checkServiceWrap(bytes(ben.signing_public), wrapped, ctx);
    expect(() =>
      checkServiceWrap(bytes(ana.signing_public), wrapped, ctx),
    ).toThrow("does not prove who made it");
  });

  test("refuses keys of the wrong size, and other methods for a key service", () => {
    const key = bytes(examples.keys["2"]);
    const signer = signingKeypair(bytes(examples.people.ana.secret));
    const { public_spki, recipient } = examples.key_service;
    const ctx = { scopeId: "s", memberUserId: recipient, keyEpoch: 2 };
    const short = new Uint8Array(31);
    expect(() => sealPreviousKey(key, "s", 2, short)).toThrow("32 bytes");
    expect(() =>
      wrapForKeyService(signer, bytes(public_spki), short, ctx),
    ).toThrow("32 bytes");

    const aad = buildAad(
      "lore-previous-key-v1",
      "s",
      new Uint8Array([0, 0, 0, 2]),
    );
    const sealed = seal(key, short, aad, { keyEpoch: 2 });
    expect(() => openPreviousKey(key, "s", 2, sealed)).toThrow("32 bytes");

    const wrapped = wrapForKeyService(signer, bytes(public_spki), key, ctx);
    wrapped[0] = 2;
    expect(() => checkServiceWrap(signer.publicKey, wrapped, ctx)).toThrow(
      "not for a key service",
    );
  });

  test("a scope's first version may be 0, as in today's teams", () => {
    const signer = signingKeypair(bytes(examples.people.ana.secret));
    const { public_spki, recipient } = examples.key_service;
    const ctx = { scopeId: "s", memberUserId: recipient, keyEpoch: 0 };
    const key = bytes(examples.keys["1"]);
    const wrapped = wrapForKeyService(signer, bytes(public_spki), key, ctx);
    expect(
      keyService(checkServiceWrap(signer.publicKey, wrapped, ctx)),
    ).toEqual(Buffer.from(key));
  });

  test("still writes each kind", async () => {
    const ana = examples.people.ana;
    const secretKey = bytes(ana.secret);
    const publicKey = identityPublicKey(secretKey);
    const signer = signingKeypair(secretKey);
    expect(hex(publicKey)).toBe(ana.public);
    expect(hex(signer.publicKey)).toBe(ana.signing_public);
    for (const x of examples.sealed) {
      const key = bytes(x.opens_to);
      const ctx = {
        scopeId: x.scope,
        memberUserId: x.recipient,
        keyEpoch: x.version,
      };
      const made =
        x.method === "previous"
          ? sealPreviousKey(bytes(examples.keys["2"]), x.scope, x.version, key)
          : x.method === 4
            ? wrapForKeyService(
                signer,
                bytes(examples.key_service.public_spki),
                key,
                ctx,
              )
            : await wrapDekAuthenticated(
                { secretKey, publicKey },
                bytes(
                  x.recipient.startsWith("company:")
                    ? examples.company.public
                    : (Object.values(examples.people).find(
                        (p) => p.account === x.recipient,
                      )?.public ?? ""),
                ),
                key,
                ctx,
              );
      expect(made.length).toBe(bytes(x.sealed).length);
      expect(made[0]).toBe(bytes(x.sealed)[0]);
      if (x.method === "previous")
        expect(parseHeader(made).keyEpoch).toBe(x.version);
      expect(hex(await openKey({ ...x, sealed: hex(made) }))).toBe(x.opens_to);
    }
  });

  test("the company's card names its keys, and an admin signed it", () => {
    const { place, body, block } = examples.company_card;
    const secret = bytes(examples.people.ana.secret);
    expect(openBlock(place, bytes(block)).body).toEqual(utf8(body));
    expect(hex(signBlock(place, signingKeypair(secret), utf8(body)))).toBe(
      block,
    );
    expect(() => openBlock({ ...place, revision: 2 }, bytes(block))).toThrow(
      "signature",
    );

    const card = JSON.parse(body) as {
      keys: { recipient: string; method: 2 | 4; public: string }[];
    };
    const names = card.keys.map((k) =>
      companyRecipient(k.method, Buffer.from(k.public, "base64url")),
    );
    expect(names).toEqual(card.keys.map((k) => k.recipient));
    expect(names).toEqual([
      examples.company.recipient,
      examples.key_service.recipient,
    ]);
    // The server's column for recipients takes 64 characters.
    for (const name of names) expect(name.length).toBeLessThanOrEqual(64);
  });

  test("a key service has to have an RSA key of 3072 bits", () => {
    const signer = signingKeypair(bytes(examples.people.ana.secret));
    const ctx = { scopeId: "s", memberUserId: "company:x", keyEpoch: 1 };
    const x25519 = Buffer.concat([
      Buffer.from("302a300506032b656e032100", "hex"),
      bytes(examples.company.public),
    ]);
    const short = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsa2048 = short.publicKey.export({ format: "der", type: "spki" });
    for (const publicKey of [x25519, rsa2048])
      expect(() =>
        wrapForKeyService(signer, publicKey, bytes(examples.keys["1"]), ctx),
      ).toThrow("needs an RSA key");
  });
});
