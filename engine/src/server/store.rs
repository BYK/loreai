//! One account's memory: an encrypted SQLite file, and a small index of vector
//! signatures that is in memory only while the store is open.
//!
//! The caller brings the key with each request. Everything on disk is encrypted
//! with it, the search index and the write-ahead log included, and temporary data
//! stays in memory.
use super::vectors::{Signatures, Vector};
use crate::code::sha256_hex;
use crate::harness::Kind;
use crate::paths::private_dir;
use crate::wire::{MAX_PASSAGE_BYTES, SessionPart, Status, StatusRequest};
use anyhow::{Result, bail};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::{Mutex, MutexGuard, RwLock};
use std::time::Duration;

/// Add a step for every change. Rows are the only copy of some sessions, so no
/// step may drop them.
const STEPS: [&str; 1] = ["
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sessions (
  id      INTEGER PRIMARY KEY,
  author  TEXT NOT NULL,      -- the account it came from
  harness TEXT NOT NULL,
  native  TEXT NOT NULL,      -- the harness's own session ID
  project TEXT NOT NULL,
  root    TEXT NOT NULL,
  cwd     TEXT NOT NULL,
  title   TEXT,
  started INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  UNIQUE (harness, native)
);
CREATE INDEX sessions_project ON sessions (project, updated);
CREATE INDEX sessions_root ON sessions (root);
CREATE TABLE passages (
  id      INTEGER PRIMARY KEY AUTOINCREMENT, -- agents hold on to these numbers
  session INTEGER NOT NULL REFERENCES sessions (id),
  kind    TEXT NOT NULL,
  at      INTEGER NOT NULL,
  digest  BLOB NOT NULL,      -- of kind, time and text, to know what was sent before
  text    TEXT NOT NULL,
  UNIQUE (session, digest)
);
CREATE INDEX passages_order ON passages (session, at, id);
CREATE INDEX passages_place ON passages (id, session); -- without reading any text
CREATE VIRTUAL TABLE passages_fts USING fts5 (
  text, content = 'passages', content_rowid = 'id', tokenize = 'porter unicode61'
);
CREATE TRIGGER passages_added AFTER INSERT ON passages BEGIN
  INSERT INTO passages_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TABLE waiting (passage INTEGER PRIMARY KEY); -- for a vector
CREATE TABLE vectors (passage INTEGER PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE signatures (passage INTEGER PRIMARY KEY, session INTEGER NOT NULL, bits BLOB NOT NULL);
"];

/// What tools print is found by its words. Only talk is worth a vector.
const EMBEDDED_KINDS: &str = "('user', 'assistant', 'summary')";
/// "yes", "go on" and the like mean nothing alone.
const MIN_EMBEDDED_CHARS: usize = 16;

/// The key does not fit the store.
#[derive(Debug)]
pub struct WrongKey;

impl std::fmt::Display for WrongKey {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("this key does not open the account's memory")
    }
}

impl std::error::Error for WrongKey {}

pub struct Store {
    account: String,
    key_hash: String,
    model: Option<String>,
    writer: Mutex<Connection>,
    reader: Mutex<Connection>,
    signatures: RwLock<Signatures>,
}

/// A passage that waits for its vector.
pub struct Waiting {
    pub id: i64,
    pub text: String,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic elsewhere rolled its transaction back, so the connection is fine.
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn connect(path: &Path, key: &str) -> Result<Connection> {
    if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!(WrongKey);
    }
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(10))?;
    // A client with the wrong key is not worth a line in the server's log.
    db.pragma_update(None, "cipher_log_level", "NONE")?;
    // The 32 bytes are random already, so no password stretching is needed.
    db.pragma_update(None, "key", format!("x'{key}'"))?;
    let readable = db.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()));
    if let Err(rusqlite::Error::SqliteFailure(e, _)) = &readable
        && e.code == rusqlite::ErrorCode::NotADatabase
    {
        bail!(WrongKey);
    }
    readable?;
    db.pragma_update(None, "temp_store", "MEMORY")?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "cache_size", -4_000)?;
    Ok(db)
}

fn migrate(db: &mut Connection) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: usize = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version > STEPS.len() {
        bail!("this memory was written by a newer version of the engine");
    }
    for step in &STEPS[version..] {
        tx.execute_batch(step)?;
    }
    tx.pragma_update(None, "user_version", STEPS.len())?;
    tx.commit()?;
    Ok(())
}

impl Store {
    /// `model` names what turns text into vectors, or is `None` without one.
    pub fn open(dir: &Path, account: &str, key: &str, model: Option<&str>) -> Result<Store> {
        private_dir(dir)?;
        let path = dir.join("memory.db");
        let mut writer = connect(&path, key)?;
        migrate(&mut writer)?;
        if let Some(model) = model {
            use_model(&mut writer, model)?;
        }
        let mut signatures = Signatures::default();
        if model.is_some() {
            let mut all = writer.prepare("SELECT passage, session, bits FROM signatures")?;
            let mut rows = all.query([])?;
            while let Some(r) = rows.next()? {
                signatures.add(r.get(0)?, r.get(1)?, r.get_ref(2)?.as_blob()?);
            }
        }
        Ok(Store {
            account: account.to_string(),
            key_hash: sha256_hex(key.as_bytes()),
            model: model.map(str::to_string),
            reader: Mutex::new(connect(&path, key)?),
            writer: Mutex::new(writer),
            signatures: RwLock::new(signatures),
        })
    }

    pub fn opens_with(&self, key: &str) -> bool {
        // Comparing hashes tells an attacker nothing through its timing.
        self.key_hash == sha256_hex(key.as_bytes())
    }

    pub fn reader(&self) -> MutexGuard<'_, Connection> {
        lock(&self.reader)
    }

    /// Adds what is new and returns how much that was.
    pub fn add(&self, parts: &[SessionPart]) -> Result<usize> {
        let mut db = lock(&self.writer);
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut added = 0;
        {
            let mut insert = tx.prepare_cached(
                "INSERT OR IGNORE INTO passages (session, kind, at, digest, text)
                 VALUES (?, ?, ?, ?, ?)",
            )?;
            let mut wait = tx.prepare_cached("INSERT INTO waiting (passage) VALUES (?)")?;
            for part in parts {
                let times = || part.passages.iter().map(|p| p.at).filter(|at| *at > 0);
                let session: i64 = tx
                    .prepare_cached(
                        "INSERT INTO sessions
                           (author, harness, native, project, root, cwd, title, started, updated)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, coalesce(?7, ?8), ?9, ?10)
                         ON CONFLICT (harness, native) DO UPDATE SET
                           title = coalesce(?7, title, ?8),
                           started = CASE WHEN started = 0 THEN ?9 WHEN ?9 = 0 THEN started
                                          ELSE min(started, ?9) END,
                           updated = max(updated, ?10)
                         RETURNING id",
                    )?
                    .query_row(
                        params![
                            self.account,
                            part.harness,
                            part.native,
                            part.project,
                            part.root,
                            part.cwd,
                            part.title,
                            part.opening,
                            times().min().unwrap_or(0),
                            times().max().unwrap_or(0),
                        ],
                        |r| r.get(0),
                    )?;
                for p in &part.passages {
                    if p.text.len() > MAX_PASSAGE_BYTES {
                        bail!("a passage is longer than {MAX_PASSAGE_BYTES} bytes");
                    }
                    let kind = p.kind.id();
                    let new = insert.execute(params![
                        session,
                        kind,
                        p.at,
                        digest(kind, p.at, &p.text),
                        p.text
                    ])?;
                    if new > 0 && is_embedded(p.kind, &p.text) {
                        wait.execute([tx.last_insert_rowid()])?;
                    }
                    added += new;
                }
            }
        }
        tx.commit()?;
        Ok(added)
    }

    /// The next passages to embed, newest first, within both limits.
    pub fn waiting(&self, count: usize, bytes: usize) -> Result<Vec<Waiting>> {
        let db = self.reader();
        let mut next = db.prepare_cached(
            "SELECT p.id, p.text FROM waiting w JOIN passages p ON p.id = w.passage
             ORDER BY w.passage DESC LIMIT ?",
        )?;
        let mut rows = next.query([count as i64])?;
        let mut out: Vec<Waiting> = Vec::new();
        let mut size = 0;
        while let Some(r) = rows.next()? {
            let text: String = r.get(1)?;
            size += text.len();
            if size > bytes && !out.is_empty() {
                break;
            }
            out.push(Waiting {
                id: r.get(0)?,
                text,
            });
        }
        Ok(out)
    }

    pub fn embedded(&self, vectors: &[(i64, Vector)]) -> Result<()> {
        let mut db = lock(&self.writer);
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut done = Vec::new();
        {
            let mut finish = tx.prepare_cached("DELETE FROM waiting WHERE passage = ?")?;
            let mut vector =
                tx.prepare_cached("INSERT OR REPLACE INTO vectors (passage, data) VALUES (?, ?)")?;
            let mut signature = tx.prepare_cached(
                "INSERT OR REPLACE INTO signatures (passage, session, bits)
                 SELECT id, session, ? FROM passages WHERE id = ? RETURNING session",
            )?;
            for (id, v) in vectors {
                if finish.execute([id])? == 0 {
                    continue;
                }
                vector.execute(params![id, v.bytes()])?;
                let bits = v.signature();
                let session: i64 = signature.query_row(params![bits, id], |r| r.get(0))?;
                done.push((*id, session, bits));
            }
        }
        tx.commit()?;
        let mut index = self.signatures.write().unwrap_or_else(|e| e.into_inner());
        for (id, session, bits) in done {
            index.add(id, session, &bits);
        }
        Ok(())
    }

    /// Gives up on a passage that the embedder refuses. Its words still work.
    pub fn skip(&self, id: i64) -> Result<()> {
        lock(&self.writer).execute("DELETE FROM waiting WHERE passage = ?", [id])?;
        Ok(())
    }

    /// The passages closest in meaning, best first. The signatures pick the
    /// candidates and the full vectors put them in order.
    pub fn nearest(
        &self,
        db: &Connection,
        query: &Vector,
        sessions: &[i64],
        candidates: usize,
        count: usize,
    ) -> Result<Vec<(i64, f32)>> {
        let picked = self
            .signatures
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .nearest(&query.signature(), sessions, candidates);
        let mut get = db.prepare_cached("SELECT data FROM vectors WHERE passage = ?")?;
        let mut out = Vec::with_capacity(picked.len());
        for id in picked {
            // One that was added a moment ago may not be visible to this reader.
            let score = get
                .query_row([id], |r| Ok(query.cosine(r.get_ref(0)?.as_blob()?)))
                .optional()?;
            out.extend(score.map(|s| (id, s)));
        }
        out.sort_by(|a, b| b.1.total_cmp(&a.1));
        out.truncate(count);
        Ok(out)
    }

    pub fn status(&self, ask: &StatusRequest) -> Result<Status> {
        let db = self.reader();
        let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, usize>(0));
        let except = ask.session.as_deref().unwrap_or_default();
        let latest = db
            .prepare_cached(
                "SELECT updated, title FROM sessions
                 WHERE (project = ? OR root = ?) AND native <> ? AND title IS NOT NULL
                 ORDER BY updated DESC LIMIT 5",
            )?
            .query_map(params![ask.project, ask.root, except], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Status {
            account: self.account.clone(),
            sessions: count("SELECT count(*) FROM sessions")?,
            passages: count("SELECT count(*) FROM passages")?,
            projects: count("SELECT count(DISTINCT project) FROM sessions")?,
            embedded: count("SELECT count(*) FROM signatures")?,
            waiting: count("SELECT count(*) FROM waiting")?,
            embeddings: self.model.clone(),
            here: db.query_row(
                "SELECT count(*) FROM sessions WHERE (project = ? OR root = ?) AND native <> ?",
                params![ask.project, ask.root, except],
                |r| r.get(0),
            )?,
            latest,
        })
    }
}

fn is_embedded(kind: Kind, text: &str) -> bool {
    matches!(kind, Kind::User | Kind::Assistant | Kind::Summary)
        && text.chars().count() >= MIN_EMBEDDED_CHARS
}

fn digest(kind: &str, at: i64, text: &str) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(kind);
    hash.update(at.to_le_bytes());
    hash.update(text);
    hash.finalize()[..16].to_vec()
}

/// Vectors of two models cannot be compared, so a new model starts over.
fn use_model(db: &mut Connection, model: &str) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let before: Option<String> = tx
        .query_row("SELECT value FROM meta WHERE key = 'model'", [], |r| {
            r.get(0)
        })
        .optional()?;
    if before.as_deref() != Some(model) {
        tx.execute_batch(&format!(
            "DELETE FROM vectors;
             DELETE FROM signatures;
             INSERT OR IGNORE INTO waiting SELECT id FROM passages
               WHERE kind IN {EMBEDDED_KINDS} AND length(text) >= {MIN_EMBEDDED_CHARS};"
        ))?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('model', ?)",
            [model],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::wire::Passage;
    use std::fs;

    pub const KEY: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

    pub fn part(native: &str, project: &str, passages: &[(Kind, i64, &str)]) -> SessionPart {
        SessionPart {
            harness: "claude".into(),
            native: native.into(),
            project: project.into(),
            root: format!("here:/{project}"),
            cwd: format!("/{project}"),
            title: None,
            opening: passages.first().map(|p| p.2.to_string()),
            passages: passages
                .iter()
                .map(|(kind, at, text)| Passage {
                    kind: *kind,
                    at: *at,
                    text: text.to_string(),
                })
                .collect(),
        }
    }

    fn ask(project: &str) -> StatusRequest {
        StatusRequest {
            project: project.into(),
            root: String::new(),
            session: None,
        }
    }

    #[test]
    fn nothing_readable_reaches_the_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(tmp.path(), "a", KEY, None).unwrap();
        let said = "the harbour master prefers turquoise lighthouses";
        store
            .add(&[part(
                "s1",
                "github.com/acme/widgets",
                &[(Kind::User, 5, said)],
            )])
            .unwrap();
        // Read while it is open, so the write-ahead log is there too.
        let mut files = 0;
        for file in fs::read_dir(tmp.path()).unwrap() {
            let bytes = fs::read(file.unwrap().path()).unwrap();
            files += usize::from(!bytes.is_empty());
            for secret in ["turquoise", "widgets", "SQLite format"] {
                let found = bytes.windows(secret.len()).any(|w| w == secret.as_bytes());
                assert!(!found, "{secret} is readable");
            }
        }
        assert!(files >= 2, "expected the store and its log");
        drop(store);

        let wrong = KEY.replace('0', "1");
        for key in [wrong.as_str(), "", "x' OR 1"] {
            let Err(why) = Store::open(tmp.path(), "a", key, None) else {
                panic!("{key} opened it");
            };
            assert!(why.is::<WrongKey>(), "{why:#}");
        }
        let store = Store::open(tmp.path(), "a", KEY, None).unwrap();
        assert_eq!(store.status(&ask("x")).unwrap().passages, 1);
    }

    #[test]
    fn sending_twice_adds_once_but_repeated_words_stay() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(tmp.path(), "a", KEY, None).unwrap();
        let sent = part(
            "s1",
            "p",
            &[(Kind::User, 5, "go on"), (Kind::User, 9, "go on")],
        );
        assert_eq!(store.add(std::slice::from_ref(&sent)).unwrap(), 2);
        assert_eq!(store.add(&[sent]).unwrap(), 0);
        let mut named = part("s1", "p", &[(Kind::User, 12, "and then")]);
        named.title = Some("Fix the build".into());
        store.add(&[named]).unwrap();
        // A later part without a title keeps the one we have.
        store
            .add(&[part("s1", "p", &[(Kind::User, 15, "more")])])
            .unwrap();
        let status = store.status(&ask("p")).unwrap();
        assert_eq!((status.sessions, status.passages, status.here), (1, 4, 1));
        assert_eq!(status.latest, [(15, "Fix the build".to_string())]);
    }

    #[test]
    fn a_new_model_embeds_everything_again() {
        let tmp = tempfile::tempdir().unwrap();
        let long = "a sentence that is long enough";
        {
            // Sent before the server had an embedder at all.
            let store = Store::open(tmp.path(), "a", KEY, None).unwrap();
            store
                .add(&[part(
                    "s1",
                    "p",
                    &[
                        (Kind::User, 1, long),
                        (Kind::User, 2, "yes"),
                        (Kind::Tool, 3, long),
                    ],
                )])
                .unwrap();
        }
        let finish = |model: &str| {
            let store = Store::open(tmp.path(), "a", KEY, Some(model)).unwrap();
            let waiting = store.waiting(10, 1000).unwrap();
            let vectors: Vec<_> = waiting
                .iter()
                .map(|w| (w.id, Vector::from_floats(&[1.0; 64]).unwrap()))
                .collect();
            store.embedded(&vectors).unwrap();
            waiting.len()
        };
        assert_eq!(finish("one"), 1, "only talk of some length");
        assert_eq!(finish("one"), 0);
        assert_eq!(finish("two"), 1);
    }
}
