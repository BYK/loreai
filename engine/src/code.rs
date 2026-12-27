//! The one secret of an account.
//!
//! The server makes it, shows it once and forgets it. Clients turn it into a
//! token, which says who they are, and a key, which opens the account's store.
//! The server keeps a hash of the token and nothing of the key, so its disk alone
//! can neither sign in nor be read.
use anyhow::{Context, Result};
use sha2::{Digest, Sha256};

const PREFIX: &str = "lore_";

#[derive(Clone)]
pub struct Code([u8; 32]);

impl Code {
    pub fn new() -> Result<Code> {
        Ok(Code(random()?))
    }

    pub fn parse(text: &str) -> Result<Code> {
        text.trim()
            .strip_prefix(PREFIX)
            .and_then(unhex)
            .and_then(|bytes| bytes.try_into().ok())
            .map(Code)
            .context(
                "that is not a Lore code. It starts with lore_ and has 64 characters after that",
            )
    }

    /// For the person to keep. Never printed anywhere else.
    pub fn reveal(&self) -> String {
        format!("{PREFIX}{}", hex(&self.0))
    }

    fn derive(&self, purpose: &str) -> String {
        let mut hash = Sha256::new();
        hash.update(purpose.as_bytes());
        hash.update([0]);
        hash.update(self.0);
        hex(&hash.finalize())
    }

    pub fn token(&self) -> String {
        self.derive("lore token")
    }

    pub fn key(&self) -> String {
        self.derive("lore store key")
    }

    pub fn token_hash(&self) -> String {
        sha256_hex(self.token().as_bytes())
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
    Ok(bytes)
}

pub fn random_hex<const N: usize>() -> Result<String> {
    Ok(hex(&random::<N>()?))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.is_ascii() {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_survives_being_copied_and_gives_two_separate_secrets() {
        let code = Code::new().unwrap();
        let copy = Code::parse(&format!(" {}\n", code.reveal())).unwrap();
        assert_eq!(copy.token(), code.token());
        assert_eq!(copy.key(), code.key());
        assert_ne!(code.token(), code.key());
        assert_ne!(code.token(), code.token_hash());
        assert_ne!(Code::new().unwrap().key(), code.key());
        for bad in ["", "lore_", "lore_12", "lore_ğğ", &code.token()] {
            assert!(Code::parse(bad).is_err(), "{bad}");
        }
    }
}
