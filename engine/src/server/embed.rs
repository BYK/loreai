//! Turns text into vectors, always on another machine: at Voyage, or on any server
//! with OpenAI's embeddings API, such as one that runs an open model for people who
//! want no text to leave their own servers.
//!
//! Failures never say what the text was, nor repeat what the other side answered.
use super::vectors::Vector;
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::json;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const VOYAGE_URL: &str = "https://api.voyageai.com/v1";
const VOYAGE_MODEL: &str = "voyage-4-lite";
const VOYAGE_NUMBERS: usize = 1024;

/// A batch stays far below every provider's limit, even at one token per byte.
pub const BATCH_COUNT: usize = 128;
pub const BATCH_BYTES: usize = 100_000;
const BATCH_TIME: Duration = Duration::from_secs(60);
/// A person waits for this one. Without an answer, words have to do.
const QUERY_TIME: Duration = Duration::from_secs(2);
/// How long to leave a failing provider alone.
const PAUSE: Duration = Duration::from_secs(30);

pub struct Embedder {
    agent: ureq::Agent,
    voyage: bool,
    url: String,
    key: Option<String>,
    model: String,
    numbers: Option<usize>,
    query_prefix: String,
    document_prefix: String,
    paused_until: Mutex<Option<Instant>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Role {
    Query,
    Document,
}

#[derive(Debug, PartialEq)]
pub enum Failure {
    /// The provider does not take this request, and will not later either.
    Refused(u16),
    /// Try again later.
    Down(String),
}

#[derive(Deserialize)]
struct Answer {
    data: Vec<Item>,
}

#[derive(Deserialize)]
struct Item {
    index: usize,
    embedding: Vec<f32>,
}

impl Embedder {
    /// Reads the settings with `get`, usually from the environment.
    pub fn from_settings(get: impl Fn(&str) -> Option<String>) -> Result<Option<Embedder>> {
        let get = |name: &str| get(name).filter(|v| !v.trim().is_empty());
        let key = get("VOYAGE_API_KEY");
        let provider = get("LORE_EMBED_PROVIDER")
            .unwrap_or_else(|| if key.is_some() { "voyage" } else { "none" }.into());
        let numbers = get("LORE_EMBED_DIMENSIONS")
            .map(|n| n.parse().context("LORE_EMBED_DIMENSIONS is not a number"))
            .transpose()?;
        let url = get("LORE_EMBED_URL");
        let model = get("LORE_EMBED_MODEL");
        let voyage = match provider.as_str() {
            "none" => return Ok(None),
            "voyage" => true,
            "openai" => false,
            _ => bail!("LORE_EMBED_PROVIDER has to be voyage, openai or none"),
        };
        let (url, key, model, numbers) = if voyage {
            (
                url.unwrap_or_else(|| VOYAGE_URL.into()),
                Some(key.context("Voyage needs VOYAGE_API_KEY")?),
                model.unwrap_or_else(|| VOYAGE_MODEL.into()),
                Some(numbers.unwrap_or(VOYAGE_NUMBERS)),
            )
        } else {
            (
                url.context("openai needs LORE_EMBED_URL, such as http://localhost:8080/v1")?,
                get("LORE_EMBED_KEY"),
                model.context("openai needs LORE_EMBED_MODEL")?,
                numbers,
            )
        };
        let agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .tls_config(crate::client::tls())
            .build()
            .into();
        Ok(Some(Embedder {
            agent,
            voyage,
            url: url.trim_end_matches('/').to_string(),
            key,
            model,
            numbers,
            query_prefix: get("LORE_EMBED_QUERY_PREFIX").unwrap_or_default(),
            document_prefix: get("LORE_EMBED_DOCUMENT_PREFIX").unwrap_or_default(),
            paused_until: Mutex::new(None),
        }))
    }

    /// Everything that changes what the vectors mean.
    pub fn name(&self) -> String {
        let mut name = self.model.clone();
        if let Some(numbers) = self.numbers {
            name.push_str(&format!(" at {numbers}"));
        }
        if !self.document_prefix.is_empty() {
            name.push_str(&format!(" after {:?}", self.document_prefix));
        }
        name
    }

    /// Where the text goes, for the person who runs the server.
    pub fn place(&self) -> &str {
        &self.url
    }

    pub fn documents(&self, texts: &[&str]) -> Result<Vec<Vector>, Failure> {
        self.embed(texts, Role::Document, BATCH_TIME)
    }

    /// `None` when the provider is failing or too slow.
    pub fn query(&self, text: &str) -> Option<Vector> {
        if self.pause_left().is_some() {
            return None;
        }
        self.embed(&[text], Role::Query, QUERY_TIME).ok()?.pop()
    }

    pub fn pause_left(&self) -> Option<Duration> {
        let until = *self.paused_until.lock().unwrap_or_else(|e| e.into_inner());
        until?.checked_duration_since(Instant::now())
    }

    fn embed(&self, texts: &[&str], role: Role, time: Duration) -> Result<Vec<Vector>, Failure> {
        let got = self.ask(texts, role, time);
        if matches!(got, Err(Failure::Down(_))) {
            *self.paused_until.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(Instant::now() + PAUSE);
        }
        got
    }

    fn ask(&self, texts: &[&str], role: Role, time: Duration) -> Result<Vec<Vector>, Failure> {
        let prefix = match role {
            Role::Query => &self.query_prefix,
            Role::Document => &self.document_prefix,
        };
        let input: Vec<String> = texts.iter().map(|t| format!("{prefix}{t}")).collect();
        let mut body = json!({"model": self.model, "input": input});
        if self.voyage {
            let role = if role == Role::Query {
                "query"
            } else {
                "document"
            };
            body["input_type"] = role.into();
            body["output_dimension"] = self.numbers.into();
            body["output_dtype"] = "int8".into();
        } else if let Some(numbers) = self.numbers {
            body["dimensions"] = numbers.into();
        }
        let mut request = self
            .agent
            .post(format!("{}/embeddings", self.url))
            .config()
            .timeout_global(Some(time))
            .build();
        if let Some(key) = &self.key {
            request = request.header("authorization", format!("Bearer {key}"));
        }
        let mut answer = request
            .send_json(&body)
            .map_err(|e| Failure::Down(format!("no answer ({})", kind_of(&e))))?;
        let status = answer.status().as_u16();
        match status {
            200 => {}
            400 | 413 | 422 => return Err(Failure::Refused(status)),
            _ => return Err(Failure::Down(format!("HTTP {status}"))),
        }
        let odd = || Failure::Down("an answer that makes no sense".into());
        let mut items = answer
            .body_mut()
            .with_config()
            .limit(256 * 1024 * 1024)
            .read_json::<Answer>()
            .map_err(|_| odd())?
            .data;
        items.sort_by_key(|i| i.index);
        // A vector on the wrong passage would never be noticed later.
        if items.len() != texts.len() || items.iter().enumerate().any(|(i, it)| it.index != i) {
            return Err(odd());
        }
        let vectors: Vec<Vector> = items
            .iter()
            .map(|i| Vector::from_floats(&i.embedding))
            .collect::<Result<_>>()
            .map_err(|_| odd())?;
        let wanted = self
            .numbers
            .unwrap_or(vectors.first().map_or(0, Vector::len));
        if vectors.iter().any(|v| v.len() != wanted) {
            return Err(odd());
        }
        Ok(vectors)
    }
}

fn kind_of(error: &ureq::Error) -> &'static str {
    match error {
        ureq::Error::Timeout(_) => "too slow",
        ureq::Error::HostNotFound => "unknown host",
        ureq::Error::Tls(_) | ureq::Error::Rustls(_) => "TLS",
        _ => "connection failed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(list: &[(&str, &str)]) -> Result<Option<Embedder>> {
        Embedder::from_settings(|name| {
            let found = list.iter().find(|(n, _)| *n == name);
            found.map(|(_, v)| v.to_string())
        })
    }

    #[test]
    fn text_goes_nowhere_unless_a_place_is_set() {
        assert!(settings(&[]).unwrap().is_none());
        let voyage = ("VOYAGE_API_KEY", "k");
        let none = ("LORE_EMBED_PROVIDER", "none");
        assert!(settings(&[voyage, none]).unwrap().is_none());
        let found = settings(&[voyage]).unwrap().unwrap();
        assert_eq!(found.place(), VOYAGE_URL);
        assert_eq!(found.name(), "voyage-4-lite at 1024");

        let own = [
            voyage,
            ("LORE_EMBED_PROVIDER", "openai"),
            ("LORE_EMBED_URL", "http://10.0.0.5/v1/"),
            ("LORE_EMBED_MODEL", "voyage-4-nano"),
        ];
        let found = settings(&own).unwrap().unwrap();
        assert_eq!(found.place(), "http://10.0.0.5/v1");
        assert_eq!(found.key, None, "Voyage's key must not go elsewhere");
        for missing in [2, 3] {
            assert!(settings(&own[..missing]).is_err());
        }
        assert!(settings(&[("LORE_EMBED_PROVIDER", "voyage")]).is_err());
        assert!(settings(&[("LORE_EMBED_PROVIDER", "Voyage")]).is_err());
    }
}
