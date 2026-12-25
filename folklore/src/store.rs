//! One SQLite file, private to the user, with two parts.
//!
//! The history is a copy of the session files' own lines. Agents delete old
//! sessions and rewrite others, so it can be the only copy: it only grows, and no
//! update of this program may drop it. The index is made from it and can go.
use crate::paths;
use anyhow::{Context, Result};
use rusqlite::{Connection, params};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Bump when the index or the parsing changes. The index is then made again from
/// the history.
const VERSION: i64 = 2;

/// Change these tables only in ways that keep every row.
const HISTORY: &str = "
CREATE TABLE IF NOT EXISTS history (
  id      INTEGER PRIMARY KEY,
  path    TEXT NOT NULL,      -- without .zst
  copy    INTEGER NOT NULL,   -- goes up when the file is rewritten
  harness TEXT NOT NULL,
  UNIQUE (path, copy)
);
CREATE TABLE IF NOT EXISTS history_parts (
  history INTEGER NOT NULL REFERENCES history (id),
  offset  INTEGER NOT NULL,   -- where it starts in the file
  data    BLOB NOT NULL,      -- whole lines, as zstd
  PRIMARY KEY (history, offset)
);
CREATE TABLE IF NOT EXISTS folders (
  cwd     TEXT PRIMARY KEY,   -- which project it was, for when it is gone
  project TEXT NOT NULL,
  root    TEXT NOT NULL
);
";

const INDEX: &str = "
CREATE TABLE indexed (history INTEGER PRIMARY KEY);
CREATE TABLE files (
  path    TEXT PRIMARY KEY,   -- without .zst, so compressing a file keeps its row
  size    INTEGER NOT NULL,
  mtime   INTEGER NOT NULL,
  offset  INTEGER NOT NULL,   -- bytes already indexed, always at a line start
  tail    INTEGER NOT NULL,   -- hash of what is just before offset
  session INTEGER,            -- NULL until the session has an ID
  history INTEGER,            -- NULL as long as session is
  ignored INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE sessions (
  id      INTEGER PRIMARY KEY,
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
CREATE TABLE passages (
  id      INTEGER PRIMARY KEY AUTOINCREMENT, -- agents hold on to these numbers
  session INTEGER NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  kind    TEXT NOT NULL,
  at      INTEGER NOT NULL,
  text    TEXT NOT NULL
);
CREATE INDEX passages_session ON passages (session, id);
CREATE VIRTUAL TABLE passages_fts USING fts5 (
  text, content = 'passages', content_rowid = 'id', tokenize = 'porter unicode61'
);
CREATE TRIGGER passages_added AFTER INSERT ON passages BEGIN
  INSERT INTO passages_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER passages_gone AFTER DELETE ON passages BEGIN
  INSERT INTO passages_fts (passages_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
";

pub fn path() -> PathBuf {
    paths::data_dir().join("index.db")
}

pub fn open() -> Result<Connection> {
    open_at(&path())
}

pub fn open_at(path: &Path) -> Result<Connection> {
    let dir = path.parent().context("index path has no folder")?;
    private_dir(dir)?;
    let mut db = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
    db.busy_timeout(Duration::from_secs(10))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "cache_size", -64_000)?;
    migrate(&mut db)?;
    Ok(db)
}

fn migrate(db: &mut Connection) -> Result<()> {
    let version = |db: &Connection| -> rusqlite::Result<i64> {
        db.pragma_query_value(None, "user_version", |r| r.get(0))
    };
    if version(db)? == VERSION {
        return Ok(());
    }
    // Several agents may start at once, so check again once we hold the lock.
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let found = version(&tx)?;
    if found > VERSION {
        anyhow::bail!("the index was made by a newer Folklore. Please update this one");
    }
    if found < VERSION {
        tx.execute_batch(
            "DROP TABLE IF EXISTS passages_fts; DROP TABLE IF EXISTS passages;
             DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS files;
             DROP TABLE IF EXISTS indexed;",
        )?;
        tx.execute_batch(HISTORY)?;
        tx.execute_batch(INDEX)?;
        tx.pragma_update(None, "user_version", VERSION)?;
    }
    tx.commit()?;
    Ok(())
}

/// Session text can hold secrets, so nobody else on the machine may read it.
pub fn private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub struct ProjectStats {
    pub sessions: i64,
    pub latest: Vec<(i64, String)>,
}

pub fn project_stats(db: &Connection, key: &str, except: Option<&str>) -> Result<ProjectStats> {
    let except = except.unwrap_or_default();
    let sessions = db.query_row(
        "SELECT count(*) FROM sessions WHERE project = ? AND native <> ?",
        params![key, except],
        |r| r.get(0),
    )?;
    let latest = db
        .prepare(
            "SELECT updated, title FROM sessions
             WHERE project = ? AND native <> ? AND title IS NOT NULL
             ORDER BY updated DESC LIMIT 5",
        )?
        .query_map(params![key, except], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(ProjectStats { sessions, latest })
}

pub fn totals(db: &Connection) -> Result<(i64, i64, i64)> {
    Ok(db.query_row(
        "SELECT (SELECT count(*) FROM sessions), (SELECT count(*) FROM passages),
                (SELECT count(DISTINCT project) FROM sessions)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?)
}
