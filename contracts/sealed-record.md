# Sealed record

How Lore encrypts and signs what it syncs, and how the keys reach everyone who may read it.
Examples: [sealed-records.json](examples/sealed-records.json) and
[sealed-keys.json](examples/sealed-keys.json).

Three things are stored on the sync server:

- **Sealed records**: everything people and agents wrote.
- **Sealed keys**: each key, encrypted once for everyone who may have it.
- **Company cards**: a company's public keys, signed but readable.

## Who can read what

A **scope** is a group of records with the same readers. Each scope has its own key.

| Scope | Readers |
|---|---|
| `personal`: what belongs to one person and no project | That person |
| `project`: one project | Its members, and the company if the project belongs to one |
| `unshared`: one person's notes in one project that they haven't shared | That person, and the company if its label says so |

A scope's key has a **version**, counting up. When someone leaves, the scope gets a new version,
and everything written from then on uses it.

Inside a scope, each thread has its own key, made from the scope's key. Whoever has the scope's
key can make all of them. A guest or a sandbox can be given the key of one thread and reads only that.

## Building blocks

Only published methods, through the libraries Lore already uses:

| Step | Method |
|---|---|
| Encrypting | XChaCha20-Poly1305 with a random 24-byte nonce |
| Signing | Ed25519 (RFC 8032) |
| Making one key from another | HKDF with SHA-256 (RFC 5869), empty salt, 32 bytes |
| Sealing a key for a person or company | HPKE (RFC 9180) in auth mode: X25519, HKDF-SHA256, AES-256-GCM |
| Sealing a key for a key service | RSA-OAEP with SHA-256 and MGF1 with SHA-256, empty label, 3072 bits or more |

`list(a, b, …)` joins parts without ambiguity: each part's length as 4 bytes, big-endian, then the
part. Text is UTF-8. `u32(n)` is 4 bytes, big-endian. `||` puts bytes one after the other.

`envelope(key, version, context, text)` is today's format, unchanged:

```
header   = "LE" || 0x01 || u32(version)
envelope = header || nonce (24) || XChaCha20-Poly1305(key, nonce, text, aad = header || context)
```

## A sealed record

Each record has a **place**, which the server sees: `scope`, `thread` (empty if none), `kind`,
`id` and `revision`, counting from 1.

```
place      = scope, thread, kind, id, u32(revision)
record key = HKDF(scope key, info = list("lore-record-key-v1", scope, thread))
signature  = Ed25519(signer's key, list("lore-signature-v1", place…, body))
block      = 0x01 || signer's public key (32) || signature (64) || body
record     = envelope(record key, key version, list("lore-record-v1", place…), block)
```

The signature doesn't cover the key version, so a record can be sealed again with a newer key and
keep its signature. It does cover the scope, so moving a record to another scope takes its author.

A record with an empty body was deleted. A record is at most 768 KiB, which is 1 MiB in base64.

### Kinds

| `kind` | Body | Who may write it |
|---|---|---|
| `messages` | `{"records": […]}`, [session records](session-record.md) of this thread, all from the signer's account or their agent | Any member. Later revisions only the same account |
| `file` | The bytes of a file, or one piece of it | As for `messages` |
| `scope` | The scope's label, see below. `id` is the scope's own | See below |

Other kinds follow with the work that needs them, such as summaries and knowledge. A reader keeps
records of kinds it doesn't know.

Writers put several messages of one thread into one record where they can. Checking a signature
takes about 0.1 ms, which adds up over 100,000 messages.

IDs are random, or belong to the thing itself. They are never made from the content, because the
server could then check a guess. For the same reason, no hash of the content may be stored beside a
record, unless it is made with a key.

### Labels

Every scope has one record of kind `scope` that says whose it is. Devices believe this label, not
the server.

```json
{ "type": "project", "project": "…", "company": "…", "company_opens": true }
{ "type": "unshared", "project": "…", "company": "…", "person": "…", "company_opens": true }
{ "type": "personal", "person": "…" }
```

- A project without a `company` names its owner in `person`.
- Only `company_opens` can change later. In a project, a company admin changes it. In `unshared`,
  only the person it belongs to.
- Moving a project from a person to a company means a new scope. Its author seals each record
  again. So a personal scope can never turn into one that a company reads.

### What a reader refuses

- Anything that isn't a sealed record. Readable text is never accepted in its place.
- A record that doesn't open for exactly the place it was stored under.
- A wrong signature, or one from a key that isn't a confirmed member's.
- A revision lower than one it already has, or the same revision with other content.
- A record of messages that contains another account or another thread.
- A change by someone who may not make it.

## Sealed keys

The server stores one sealed key per scope, version and recipient. The first byte says how it was
sealed:

| First byte | Recipient | How |
|---|---|---|
| `0x02` | A member, by account ID | HPKE, as in today's personal sync |
| `0x02` | `company:…`, whose key is on its admins' devices | The same |
| `0x04` | `company:…`, whose key is in AWS, Azure or Google's key service | RSA, signed by whoever made it |
| `0x4c` | `previous` | The key one version back, in an envelope |

```
0x02:     0x02 || HPKE public key (32) || ciphertext
          info = list("lore-dek-wrap-v2", scope, recipient, u32(version)), no AAD
0x04:     0x04 || signer's public key (32) || signature (64) || RSA ciphertext
          signature over list("lore-service-wrap-v1", scope, recipient, u32(version), RSA ciphertext)
previous: envelope(scope key, version, list("lore-previous-key-v1", scope, u32(version)), key of version - 1)
```

Each holds one 32-byte key. Whoever can open the newest version follows `previous` back to the
first one. So a new member, a new company key or a backup key opens older records too, without
sealing anything again. A scope's first version has no `previous`, and company keys
never have one.

Methods `0x01` and `0x03` are older. They are read where they exist, and no longer written.
Invites keep today's `eph:…` recipients.

An account's signing key comes from its secret key, so nothing new has to be backed up:
`seed = HKDF(account secret, info = list("lore-signing-key-v1"))`.

## The company's place

A company is one more recipient of a scope's key. Whether it has one is decided per scope, so the
format works for either answer to "can the company open unshared notes?":

| | `company_opens` | Sealed key for `company:…` |
|---|---|---|
| Yes | `true` | Written with every new version |
| No | `false` | None |

Going from no to yes later takes one more sealed key. Going from yes to no takes a new key version,
and the company can still read what came before.

A device seals a key for a company only if the scope's label names that company and `company_opens`
is true. It uses the keys on the **company card**:

```
card  = block, as above, with the place: company ID, "", "company-key", company ID, revision
body  = { "company": "…",
          "keys":   [{ "recipient": "company:…", "method": 2 or 4, "public": "…" }],
          "admins": [{ "account": "…", "signing": "…" }] }
recipient = "company:" || base64url(SHA-256(method byte || public key))
```

`public` is the raw X25519 key for method 2, and a DER SubjectPublicKeyInfo for method 4, in
base64url. All keys on the card get a sealed key, so a company can have several.

- The first card comes with the invite. Each later one is signed by an admin named on the card
  before it. Devices show everyone when it changes.
- For method 2, the company's secret key is 32 bytes. It is passed between admins like a scope's
  key, with the company's ID as the scope. A backup key is a copy of it. An admin's device can make
  one at any time, and nothing stored changes.
- To replace the company's key, an admin signs a new card, and every scope gets a new version.

## What the server still sees

Accounts, scopes and their members, companies and their public keys, the place of each record, key
versions, sizes and times. So it knows that a thread exists and grows, but not its title, project,
harness, or who in it is a person or an agent.

## What this does not protect

- The server can hold records back, or serve an old state to a new device.
- Someone who was removed keeps what they read. Together with the server, they could still add
  records in their own name under the old key, as if written earlier.
- A member can copy what they can read to anyone.
- Whoever has one member's secret key can read everything that member can, also from the past.
- A quantum computer could open the sealed keys one day. A method that withstands it would get a new
  first byte.

## Not in here

How devices confirm each other's keys, how a backup key is printed, and the database tables. They
come with the work that uses this format. The confirmation that ties an account to its key has to
cover its signing key as well.
