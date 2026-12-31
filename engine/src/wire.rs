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
    /// How it stays in step with other engines, if it does.
    #[serde(default)]
    pub link: Option<LinkStatus>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LinkStatus {
    pub address: String,
    /// The one project of a pass.
    pub only: Option<String>,
    pub unsent: usize,
    pub trouble: Option<String>,
}

/// Connects an account's engine to a relay. The secret stays in its store.
#[derive(Clone, Serialize, Deserialize)]
pub struct Link {
    pub address: String,
    pub token: String,
    pub secret: String,
    pub pass: Option<PassFor>,
}

/// What a pass opens. The owner's ID comes along with the pass and not from the
/// relay, which could name somebody else.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PassFor {
    pub scope: String,
    pub owner: String,
    pub project: String,
}

#[derive(Serialize, Deserialize)]
pub struct LinkRequest {
    pub link: Link,
    pub invite: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Linked {
    /// The relay does not know the account yet, so nothing was changed.
    pub needs_invite: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Synced {
    pub linked: bool,
    /// It takes longer. Asking again waits for the rest.
    pub running: bool,
    pub sent: usize,
    pub received: usize,
    pub trouble: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PassRequest {
    Add {
        project: String,
        name: String,
        read_only: bool,
    },
    List {
        project: String,
    },
    /// Always takes those along that the engine does not know.
    Remove {
        project: String,
        name: Option<String>,
    },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Failure {
    pub error: String,
}
