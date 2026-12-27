//! What the client and the server say to each other.
use crate::harness::Kind;
use serde::{Deserialize, Serialize};

/// Carries the key to the account's store. The server uses it and never saves it.
pub const KEY_HEADER: &str = "x-lore-key";
/// The longest passage the server takes. Clients cut far below this.
pub const MAX_PASSAGE_BYTES: usize = 16 * 1024;

#[derive(Debug, Serialize, Deserialize)]
pub struct Upload {
    pub sessions: Vec<SessionPart>,
}

/// Some passages of one session. Sending the same ones twice changes nothing.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SessionPart {
    pub harness: String,
    /// The harness's own session ID.
    pub native: String,
    pub project: String,
    pub root: String,
    pub cwd: String,
    /// What the harness calls the session.
    pub title: Option<String>,
    /// The user's first words, used until there is a title.
    pub opening: Option<String>,
    pub passages: Vec<Passage>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Passage {
    pub kind: Kind,
    /// Milliseconds since 1970, or 0 when unknown.
    pub at: i64,
    pub text: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Uploaded {
    pub added: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Project,
    Session,
    All,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Recall {
    pub query: String,
    pub scope: Scope,
    pub project: String,
    pub root: String,
    /// The harness's ID for the session that asks. Its passages are left out,
    /// because the agent can already see them, unless the scope is `Session`.
    pub session: Option<String>,
    /// Same, for a harness that does not say its ID but has a folder to itself.
    pub folder: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Read {
    pub id: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Text {
    pub text: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct StatusRequest {
    pub project: String,
    pub root: String,
    pub session: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Status {
    /// Changes when the account is made again, so clients know to start over.
    pub account: String,
    pub sessions: usize,
    pub passages: usize,
    pub projects: usize,
    /// Passages that can be found by meaning, and those still waiting for that.
    pub embedded: usize,
    pub waiting: usize,
    pub embeddings: Option<String>,
    pub here: usize,
    /// The latest sessions of this project: when, and the title.
    pub latest: Vec<(i64, String)>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Failure {
    pub error: String,
}
