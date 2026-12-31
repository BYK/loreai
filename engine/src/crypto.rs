//! What engines encrypt for each other, so that whatever carries it learns nothing.
//!
//! Every project has its own key. Records are sealed with it, and it is wrapped for
//! each engine that may read the project. Sealing is byte for byte the envelope of
//! `packages/core/src/crypto/envelope.ts`, so both engines can open the same records.
//!
//! A key is wrapped by its owner with HPKE in auth mode, for one reader, one project
//! and one epoch.
use crate::code::{hex, random, unhex};
use anyhow::{Context, Result, bail};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hmac::{Hmac, Mac};
use hpke::aead::AesGcm256;
use hpke::kdf::HkdfSha256;
use hpke::kem::X25519HkdfSha256;
use hpke::rand_core::{Infallible, TryCryptoRng, TryRng};
use hpke::{Deserializable, Kem, OpModeR, OpModeS, Serializable};
use sha2::Sha256;

pub type Key = [u8; 32];

const MAGIC: [u8; 2] = *b"LE";
const XCHACHA: u8 = 1;
/// Magic, scheme and epoch.
const META: usize = 7;
const NONCE: usize = 24;
/// 1 is taken by `packages/core/src/crypto/keys.ts`.
const WRAPPED_BY_SENDER: u8 = 2;
const ENCAPPED: usize = 32;

type Private = <X25519HkdfSha256 as Kem>::PrivateKey;
type Public = <X25519HkdfSha256 as Kem>::PublicKey;
type Encapped = <X25519HkdfSha256 as Kem>::EncappedKey;

/// Says what a record is for, so it cannot be passed off as another one. Lengths
/// come first: ("ab", "c") must not look like ("a", "bc").
pub fn context(parts: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for part in parts {
        out.extend((part.len() as u32).to_be_bytes());
        out.extend(*part);
    }
    out
}

pub fn seal(key: &Key, epoch: u32, context: &[u8], text: &[u8]) -> Result<Vec<u8>> {
    let nonce: [u8; NONCE] = random()?;
    let mut out = MAGIC.to_vec();
    out.push(XCHACHA);
    out.extend(epoch.to_be_bytes());
    let aad = [&out, context].concat();
    let sealed = XChaCha20Poly1305::new(key.into())
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: text,
                aad: &aad,
            },
        )
        .map_err(|_| anyhow::anyhow!("encryption failed"))?;
    out.extend(nonce);
    out.extend(sealed);
    Ok(out)
}

/// Which of the project's keys a record is sealed with. Anyone can read this.
pub fn epoch_of(sealed: &[u8]) -> Result<u32> {
    if sealed.len() < META + NONCE || sealed[..2] != MAGIC || sealed[2] != XCHACHA {
        bail!("this is not a sealed record");
    }
    Ok(u32::from_be_bytes([
        sealed[3], sealed[4], sealed[5], sealed[6],
    ]))
}

pub fn open(key: &Key, context: &[u8], sealed: &[u8]) -> Result<Vec<u8>> {
    epoch_of(sealed)?;
    let (meta, rest) = sealed.split_at(META);
    let (nonce, body) = rest.split_at(NONCE);
    let nonce: [u8; NONCE] = nonce.try_into()?;
    let aad = [meta, context].concat();
    XChaCha20Poly1305::new(key.into())
        .decrypt(
            &XNonce::from(nonce),
            Payload {
                msg: body,
                aad: &aad,
            },
        )
        .map_err(|_| anyhow::anyhow!("the record was changed, or belongs elsewhere"))
}

/// Who an engine is to other engines. All engines with the same code are the same.
pub struct Identity {
    private: Private,
    /// Its name everywhere. The public key itself, so nobody can swap one for the
    /// other.
    pub id: String,
    names: Key,
}

impl Identity {
    pub fn new(secret: &Key) -> Result<Identity> {
        let private = Private::from_bytes(secret).map_err(broken)?;
        let id = hex(&X25519HkdfSha256::sk_to_pk(&private).to_bytes());
        Ok(Identity {
            private,
            id,
            names: mac(secret, &[b"lore names"]),
        })
    }

    /// The name a project goes by outside. The same on all of one's devices, and
    /// tells others nothing, not even whether two people have the same project.
    pub fn scope_of(&self, project: &str) -> String {
        hex(&mac(&self.names, &[b"scope", project.as_bytes()])[..16])
    }

    pub fn wrap(&self, reader: &str, scope: &str, epoch: u32, key: &Key) -> Result<String> {
        let me = (self.private.clone(), public(&self.id)?);
        let (encapped, sealed) =
            hpke::single_shot_seal_with_rng::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
                &OpModeS::Auth(me),
                &public(reader)?,
                &wrapping(scope, epoch),
                key,
                &[],
                &mut Random,
            )
            .map_err(broken)?;
        let encapped = encapped.to_bytes();
        Ok(hex(
            &[&[WRAPPED_BY_SENDER], encapped.as_slice(), &sealed].concat()
        ))
    }

    /// Opens a key that `owner` wrapped for this engine. Fails for anyone else's.
    pub fn unwrap(&self, owner: &str, scope: &str, epoch: u32, wrapped: &str) -> Result<Key> {
        let bytes = unhex(wrapped).unwrap_or_default();
        if bytes.len() <= 1 + ENCAPPED || bytes[0] != WRAPPED_BY_SENDER {
            bail!("this is not a wrapped key");
        }
        let (encapped, sealed) = bytes[1..].split_at(ENCAPPED);
        let key = hpke::single_shot_open::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Auth(public(owner)?),
            &self.private,
            &Encapped::from_bytes(encapped).map_err(broken)?,
            &wrapping(scope, epoch),
            sealed,
            &[],
        )
        .map_err(|_| anyhow::anyhow!("a key does not come from the project's owner"))?;
        key.try_into()
            .map_err(|_| anyhow::anyhow!("a key has the wrong size"))
    }

    /// Hides the name of a pass from whoever stores it. That it opens also proves that
    /// the owner still meant this reader to have the key of this epoch.
    pub fn seal_name(&self, scope: &str, epoch: u32, member: &str, name: &str) -> Result<String> {
        let place = naming(scope, epoch, member);
        Ok(hex(&seal(&self.names, 0, &place, name.as_bytes())?))
    }

    pub fn open_name(&self, scope: &str, epoch: u32, member: &str, sealed: &str) -> Result<String> {
        let sealed = unhex(sealed).context("this is not a sealed name")?;
        let place = naming(scope, epoch, member);
        Ok(String::from_utf8(open(&self.names, &place, &sealed)?)?)
    }
}

fn naming(scope: &str, epoch: u32, member: &str) -> Vec<u8> {
    context(&[
        b"name",
        scope.as_bytes(),
        &epoch.to_be_bytes(),
        member.as_bytes(),
    ])
}

fn wrapping(scope: &str, epoch: u32) -> Vec<u8> {
    context(&[b"lore-dek-wrap-v2", scope.as_bytes(), &epoch.to_be_bytes()])
}

fn public(id: &str) -> Result<Public> {
    let bytes = unhex(id).context("this is not an engine's ID")?;
    Public::from_bytes(&bytes).map_err(broken)
}

fn mac(key: &Key, parts: &[&[u8]]) -> Key {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("any length is fine");
    mac.update(&context(parts));
    mac.finalize().into_bytes().into()
}

fn broken(why: hpke::HpkeError) -> anyhow::Error {
    anyhow::anyhow!("a key does not work: {why}")
}

/// The system's random numbers. Without them, nothing may go on.
struct Random;

impl TryRng for Random {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        let mut bytes = [0; 4];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u32::from_le_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        let mut bytes = [0; 8];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u64::from_le_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, bytes: &mut [u8]) -> Result<(), Infallible> {
        getrandom::fill(bytes).expect("the system has no random numbers");
        Ok(())
    }
}

impl TryCryptoRng for Random {}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(byte: u8) -> Identity {
        Identity::new(&[byte; 32]).unwrap()
    }

    fn bytes(text: &str) -> Vec<u8> {
        unhex(text).unwrap()
    }

    /// Made by `packages/core/src/crypto` on 2026-12-27, to notice any difference.
    #[test]
    fn opens_what_the_typescript_engine_sealed() {
        let key: Key = std::array::from_fn(|i| i as u8);
        let place = context(&[b"scope-1", b"knowledge", b"content", "entry-ğ".as_bytes()]);
        assert_eq!(
            hex(&place),
            "0000000773636f70652d31000000096b6e6f776c6564676500000007636f6e74656e7400000008656e7472792dc49f"
        );
        let sealed = bytes(
            "4c450100000003bf51ac74fc03d264212119b13ff36b772277682ed119e84a94ccb09d973403b5aa181deec7\
             bb3df485bc23990c550689d1686789a233f281fb554673fcc9b18473838f0ffb75a95a2d068965f79d0d4f1d\
             06f5ce",
        );
        assert_eq!(epoch_of(&sealed).unwrap(), 3);
        let text = open(&key, &place, &sealed).unwrap();
        assert_eq!(
            String::from_utf8(text).unwrap(),
            "Postgres, because of row level security. ✓"
        );

        // The same kind of identity, and the same ciphers around a wrapped key.
        let secret: Key = std::array::from_fn(|i| 200 - i as u8);
        let me = Identity::new(&secret).unwrap();
        assert_eq!(
            me.id,
            "8dafcfeeae9045ee9a78d78a99fcf32e7781e441eb073096c342b8e2dcc3b612"
        );
        let wrapped = "0145a41dc0aa1c7a611d2097510bda5c676ccf8938e1c27a34b091076d1f23017b69ce5b115f0ef5\
                       8d28118b07296cb54c1e7bb270f6ab2dff3ae08e0adadfaa7534a67981be657d6e04233c534bc77b\
                       4d";
        let raw = bytes(wrapped);
        let opened = hpke::single_shot_open::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Base,
            &me.private,
            &Encapped::from_bytes(&raw[1..33]).unwrap(),
            b"lore-dek-wrap-v1",
            &raw[33..],
            &[],
        );
        assert_eq!(opened.unwrap(), key);
        // Engines do not exchange this version among themselves.
        assert!(me.unwrap(&me.id, "scope-1", 0, wrapped).is_err());
    }

    #[test]
    fn a_record_opens_only_as_what_it_is() {
        let (key, place) = ([7; 32], context(&[b"a", b"b"]));
        let sealed = seal(&key, 2, &place, b"said").unwrap();
        assert_eq!(open(&key, &place, &sealed).unwrap(), b"said");
        assert_ne!(sealed, seal(&key, 2, &place, b"said").unwrap());
        assert!(open(&[8; 32], &place, &sealed).is_err());
        assert!(open(&key, &context(&[b"ab", b""]), &sealed).is_err());
        for i in 0..sealed.len() {
            let mut changed = sealed.clone();
            changed[i] ^= 1;
            assert!(open(&key, &place, &changed).is_err(), "byte {i}");
            assert!(open(&key, &place, &sealed[..i]).is_err(), "cut at {i}");
        }
    }

    #[test]
    fn a_key_is_only_taken_from_the_owner_for_the_same_project() {
        let (owner, reader, relay) = (identity(1), identity(2), identity(3));
        let key = [9; 32];
        let wrapped = owner.wrap(&reader.id, "s", 4, &key).unwrap();
        assert_eq!(reader.unwrap(&owner.id, "s", 4, &wrapped).unwrap(), key);
        assert!(relay.unwrap(&owner.id, "s", 4, &wrapped).is_err());
        assert!(reader.unwrap(&owner.id, "s", 5, &wrapped).is_err());
        assert!(reader.unwrap(&owner.id, "t", 4, &wrapped).is_err());
        let planted = relay.wrap(&reader.id, "s", 5, &[0; 32]).unwrap();
        assert!(reader.unwrap(&owner.id, "s", 5, &planted).is_err());
        for bad in ["", "02", "zz", &wrapped[..80]] {
            assert!(reader.unwrap(&owner.id, "s", 4, bad).is_err());
        }

        let own = owner.wrap(&owner.id, "s", 0, &key).unwrap();
        assert_eq!(owner.unwrap(&owner.id, "s", 0, &own).unwrap(), key);
    }

    #[test]
    fn names_are_stable_for_the_owner_and_mean_nothing_to_others() {
        let (a, b) = (identity(1), identity(2));
        let project = "github.com/acme/widgets";
        assert_eq!(a.scope_of(project), identity(1).scope_of(project));
        assert_ne!(a.scope_of(project), b.scope_of(project));
        assert_ne!(a.scope_of(project), a.scope_of("github.com/acme/gadgets"));
        assert_eq!(a.scope_of(project).len(), 32);
        let sealed = a.seal_name("s", 1, &b.id, "build box").unwrap();
        assert_eq!(a.open_name("s", 1, &b.id, &sealed).unwrap(), "build box");
        assert!(a.open_name("s", 2, &b.id, &sealed).is_err());
        assert!(a.open_name("t", 1, &b.id, &sealed).is_err());
        assert!(a.open_name("s", 1, &a.id, &sealed).is_err());
        assert!(b.open_name("s", 1, &b.id, &sealed).is_err());
    }
}
