//! The connection from this device to the server, and what it keeps for that.
use crate::code::{self, Code, Pass, random_hex};
use crate::paths;
use crate::wire::{
    Failure, KEY_HEADER, Link, LinkRequest, Linked, PassRequest, Read, Recall, SessionPart, Status,
    StatusRequest, Synced, Text, Upload, Uploaded,
};
use anyhow::{Context, Result, bail};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

const PATIENCE: Duration = Duration::from_secs(20);
/// A first upload can meet a server that is busy with other devices.
const UPLOAD_PATIENCE: Duration = Duration::from_secs(120);

#[derive(Clone, Serialize, Deserialize)]
pub struct Login {
    pub url: String,
    /// Or a pass, which has a code inside.
    code: String,
    /// Names this device in the paths of projects that have no repository online.
    pub device: String,
}

fn login_path() -> PathBuf {
    paths::data_dir().join("login.json")
}

impl Login {
    pub fn new(url: &str, code: &str) -> Result<Login> {
        code::parse(code)?;
        let url = address(url)?;
        // Signing in again keeps the name, or this device's projects would double.
        let device = match Login::load() {
            Ok(before) => before.device,
            Err(_) => format!("{}-{}", host_name(), random_hex::<2>()?),
        };
        Ok(Login {
            url,
            code: code.trim().to_string(),
            device,
        })
    }

    pub fn load() -> Result<Login> {
        let text = fs::read_to_string(login_path())
            .context("this device is not signed in. Run `lore-engine login <address>`")?;
        serde_json::from_str(&text)
            .with_context(|| format!("{} is damaged. Sign in again", login_path().display()))
    }

    pub fn save(&self) -> Result<()> {
        paths::private_dir(&paths::data_dir())?;
        paths::write_private(&login_path(), &serde_json::to_string_pretty(self)?)
    }

    pub fn secrets(&self) -> Result<(Code, Option<Pass>)> {
        code::parse(&self.code)
    }
}

pub fn address(url: &str) -> Result<String> {
    let url = url.trim().trim_end_matches('/');
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        bail!("the address has to start with https:// or http://");
    }
    Ok(url.to_string())
}

/// Whether what is sent there would cross a network unprotected.
pub fn is_open_to_listeners(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let host = rest.split('/').next().unwrap_or(rest);
    let local = ["localhost", "127.0.0.1", "[::1]"];
    !local.iter().any(|l| {
        host.strip_prefix(l)
            .is_some_and(|port| port.is_empty() || port.starts_with(':'))
    })
}

fn host_name() -> String {
    let out = Command::new("hostname").output();
    let name = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
    let name: String = name
        .unwrap_or_default()
        .trim()
        .split('.')
        .next()
        .unwrap_or_default()
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(24)
        .collect();
    if name.is_empty() {
        "device".into()
    } else {
        name
    }
}

/// Trusts what the machine trusts, such as a company's own certificates.
pub fn tls() -> ureq::tls::TlsConfig {
    ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build()
}

pub struct Client {
    agent: ureq::Agent,
    url: String,
    token: String,
    key: String,
}

impl Client {
    pub fn new(login: &Login) -> Result<Client> {
        let (code, _) = login.secrets()?;
        let agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            // The token and key must not follow a redirect to somewhere else.
            .max_redirects(0)
            .max_redirects_will_error(false)
            .tls_config(tls())
            .build()
            .into();
        Ok(Client {
            agent,
            url: login.url.clone(),
            token: code.token(),
            key: code.key(),
        })
    }

    fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &impl Serialize,
        time: Duration,
    ) -> Result<T> {
        let mut answer = self
            .agent
            .post(format!("{}{path}", self.url))
            .config()
            .timeout_global(Some(time))
            .build()
            .header("authorization", format!("Bearer {}", self.token))
            .header(KEY_HEADER, &self.key)
            .send_json(body)
            .with_context(|| format!("no answer from the Lore server at {}", self.url))?;
        let status = answer.status();
        let body = answer.body_mut().with_config().limit(64 * 1024 * 1024);
        if status.is_success() {
            return body
                .read_json()
                .with_context(|| format!("{} does not answer like a Lore server", self.url));
        }
        match body.read_json::<Failure>() {
            Ok(failure) => bail!("the Lore server says: {}", failure.error),
            Err(_) => bail!("{} answered with HTTP {}", self.url, status.as_u16()),
        }
    }

    pub fn upload(&self, sessions: Vec<SessionPart>) -> Result<usize> {
        let upload = Upload { sessions };
        let got: Uploaded = self.post("/v1/sessions", &upload, UPLOAD_PATIENCE)?;
        Ok(got.added)
    }

    pub fn recall(&self, recall: &Recall) -> Result<String> {
        Ok(self.post::<Text>("/v1/recall", recall, PATIENCE)?.text)
    }

    pub fn read(&self, id: i64) -> Result<String> {
        Ok(self.post::<Text>("/v1/read", &Read { id }, PATIENCE)?.text)
    }

    /// Returns false when the relay wants an invite first.
    pub fn link(&self, link: Link, invite: Option<String>) -> Result<bool> {
        let ask = LinkRequest { link, invite };
        let linked: Linked = self.post("/v1/link", &ask, UPLOAD_PATIENCE)?;
        Ok(!linked.needs_invite)
    }

    pub fn unlink(&self) -> Result<()> {
        self.post("/v1/unlink", &(), UPLOAD_PATIENCE)
    }

    pub fn passes(&self, ask: &PassRequest) -> Result<String> {
        Ok(self.post::<Text>("/v1/passes", ask, UPLOAD_PATIENCE)?.text)
    }

    /// Lets the engine send to and fetch from its relay, if it has one.
    pub fn exchange(&self) -> Result<Synced> {
        self.post("/v1/sync", &(), PATIENCE)
    }

    pub fn status(&self, ask: &StatusRequest, time: Duration) -> Result<Status> {
        self.post("/v1/status", ask, time)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_is_fine_only_on_this_machine() {
        let open = is_open_to_listeners;
        assert!(!open("https://lore.example.com"));
        assert!(!open("http://localhost:7411"));
        assert!(!open("http://127.0.0.1"));
        assert!(!open("http://[::1]:7411/x"));
        assert!(open("http://localhost.example.com"));
        assert!(open("http://10.0.0.5:7411"));
    }
}
