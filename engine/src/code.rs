//! The one secret of an account.
//!
//! The server makes it, shows it once and forgets it. Clients turn it into a
//! token, which says who they are, and a key, which opens the account's store.
//! The server keeps a hash of the token and nothing of the key, so its disk alone
//! can neither sign in nor be read.
use crate::wire::PassFor;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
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

    /// For the relay, which must not learn what opens the engine.
    pub fn relay_token(&self) -> String {
        self.derive("lore relay token")
    }

    /// The private key that other engines know this account by.
    pub fn identity(&self) -> String {
        self.derive("lore identity")
    }
}

/// A code of its own that opens one project, for a sandbox or a shared machine.
#[derive(Serialize, Deserialize)]
pub struct Pass {
    code: String,
    pub relay: String,
    pub opens: PassFor,
}

const PASS_PREFIX: &str = "lorepass_";

impl Pass {
    pub fn new(code: &Code, relay: &str, opens: PassFor) -> Pass {
        Pass {
            code: code.reveal(),
            relay: relay.into(),
            opens,
        }
    }

    pub fn reveal(&self) -> Result<String> {
        Ok(format!("{PASS_PREFIX}{}", hex(&serde_json::to_vec(self)?)))
    }
}

/// Reads what a person signs in with: a code, or a pass with its code inside.
pub fn parse(text: &str) -> Result<(Code, Option<Pass>)> {
    let Some(pass) = text.trim().strip_prefix(PASS_PREFIX) else {
        return Ok((Code::parse(text)?, None));
    };
    let bytes = unhex(pass).context("that pass is not complete")?;
    let pass: Pass = serde_json::from_slice(&bytes).context("that pass is not complete")?;
    Ok((Code::parse(&pass.code)?, Some(pass)))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub fn random<const N: usize>() -> Result<[u8; N]> {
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

pub fn unhex(text: &str) -> Option<Vec<u8>> {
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
        let all = [
            code.token(),
            code.key(),
            code.relay_token(),
            code.identity(),
        ];
        assert_eq!(
            all.iter().collect::<std::collections::HashSet<_>>().len(),
            4
        );
    }

    #[test]
    fn a_pass_carries_a_code_and_what_it_opens() {
        let code = Code::new().unwrap();
        let opens = PassFor {
            scope: "s".into(),
            owner: "o".into(),
            project: "github.com/acme/ğ".into(),
        };
        let text = Pass::new(&code, "https://relay", opens.clone())
            .reveal()
            .unwrap();
        let (same, pass) = parse(&format!("{text}\n")).unwrap();
        assert_eq!(same.key(), code.key());
        assert_eq!(pass.unwrap().opens, opens);
        assert!(parse(&code.reveal()).unwrap().1.is_none());
        assert!(parse(&text[..text.len() - 2]).is_err());
    }
}
