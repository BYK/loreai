//! Copies new lines from session files into the index.
use crate::harness::{self, Event, Harness, SessionFile};
use crate::{project, text};
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant};

/// How long one transaction may collect files.
const BATCH: Duration = Duration::from_millis(500);
const PASSAGE_BYTES: usize = 3000;
const TAIL_BYTES: u64 = 256;
const TITLE_CHARS: usize = 80;

#[derive(Default)]
pub struct Outcome {
    pub changed: usize,
    /// Files that were not reached before the deadline.
    pub left: usize,
    pub failed: usize,
}

/// Brings the index up to date, newest sessions first. With a deadline, it stops
/// soon after and says how many are left.
pub fn refresh(
    db: &mut Connection,
    files: &[SessionFile],
    deadline: Option<Instant>,
    mut progress: impl FnMut(usize, usize),
) -> Result<Outcome> {
    let known: HashMap<String, (i64, i64)> = db
        .prepare("SELECT path, size, mtime FROM files")?
        .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?
        .collect::<rusqlite::Result<_>>()?;
    let stale: Vec<&SessionFile> = files
        .iter()
        .filter(|f| known.get(&key(&f.path)) != Some(&(f.size as i64, f.mtime_ms)))
        .collect();
    let mut out = Outcome::default();
    let mut projects = HashMap::new();
    let mut done = 0;
    while done < stale.len() {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            out.left = stale.len() - done;
            break;
        }
        // Many small commits make the search index slow to build, and one big one
        // would keep other agents waiting. The write lock is taken before anything
        // is read, so two agents that start together cannot add the same lines.
        let mut tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let commit_at = Instant::now() + BATCH;
        for file in &stale[done..] {
            let mut step = tx.savepoint()?;
            match index_file(&step, file, &mut projects) {
                Ok(()) => out.changed += 1,
                // One unreadable file must not hide the rest.
                Err(_) => {
                    step.rollback()?;
                    out.failed += 1;
                }
            }
            step.commit()?;
            done += 1;
            progress(done, stale.len());
            if Instant::now() >= commit_at {
                break;
            }
        }
        tx.commit()?;
    }
    Ok(out)
}

fn key(path: &Path) -> String {
    let path = path.to_string_lossy();
    path.strip_suffix(".zst").unwrap_or(&path).to_string()
}

fn hash(bytes: &[u8]) -> i64 {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish() as i64
}

/// Reads what is new after `offset`. Returns `None` when the part before it is
/// not what we indexed, which means that the file was rewritten.
fn read_new(path: &Path, offset: u64, tail: i64) -> Result<Option<Vec<u8>>> {
    let before = offset.min(TAIL_BYTES);
    let start = offset - before;
    let mut bytes = Vec::new();
    if path.extension().is_some_and(|e| e == "zst") {
        let mut decoder = ruzstd::decoding::StreamingDecoder::new(File::open(path)?)
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        decoder.read_to_end(&mut bytes)?;
        if (bytes.len() as u64) < offset {
            return Ok(None);
        }
        bytes.drain(..start as usize);
    } else {
        let mut file = File::open(path)?;
        if file.metadata()?.len() < offset {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(start))?;
        file.read_to_end(&mut bytes)?;
    }
    let before = before as usize;
    if bytes.len() < before || hash(&bytes[..before]) != tail {
        return Ok(None);
    }
    bytes.drain(..before);
    Ok(Some(bytes))
}

struct FileRow {
    offset: u64,
    tail: i64,
    session: Option<i64>,
    ignored: bool,
}

fn index_file(
    tx: &Connection,
    file: &SessionFile,
    projects: &mut HashMap<String, project::Project>,
) -> Result<()> {
    let key = key(&file.path);
    let row = tx
        .query_row(
            "SELECT offset, tail, session, ignored FROM files WHERE path = ?",
            [&key],
            |r| {
                Ok(FileRow {
                    offset: r.get::<_, i64>(0)? as u64,
                    tail: r.get(1)?,
                    session: r.get(2)?,
                    ignored: r.get(3)?,
                })
            },
        )
        .optional()?;
    let fresh = FileRow {
        offset: 0,
        tail: hash(&[]),
        session: None,
        ignored: false,
    };
    let mut row = row.unwrap_or(fresh);
    let bytes = match read_new(&file.path, row.offset, row.tail)? {
        Some(bytes) => bytes,
        None => {
            // Rewritten: forget its passages and read it from the start.
            if let Some(session) = row.session {
                tx.execute("DELETE FROM passages WHERE session = ?", [session])?;
                tx.execute("UPDATE sessions SET title = NULL WHERE id = ?", [session])?;
            }
            row.offset = 0;
            row.tail = hash(&[]);
            read_new(&file.path, 0, row.tail)?.unwrap_or_default()
        }
    };
    // The last line may still be being written.
    let end = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
    let mut session = Session {
        harness: file.harness,
        row: row.session,
        ignored: row.ignored,
        id: None,
        cwd: None,
        remote: None,
        title: None,
        first_words: None,
        first_at: i64::MAX,
        last_at: 0,
        waiting: Vec::new(),
    };
    for line in bytes[..end].split(|&b| b == b'\n') {
        if session.ignored {
            break;
        }
        if let Ok(line) = serde_json::from_slice::<Value>(line) {
            for event in harness::parse_line(file.harness, &line) {
                session.take(event);
            }
        }
    }
    let ignored = session.ignored;
    let session = session.save(tx, projects)?;
    let offset = row.offset + end as u64;
    let tail = if end == 0 {
        row.tail
    } else if end as u64 >= offset.min(TAIL_BYTES) {
        hash(&bytes[end - offset.min(TAIL_BYTES) as usize..end])
    } else {
        // Fewer new bytes than the tail covers, so read it back.
        tail_before(&file.path, offset)?
    };
    // Until the session has an ID and a folder, start over next time.
    let (offset, tail) = match session {
        None if !ignored => (0, hash(&[])),
        _ => (offset, tail),
    };
    tx.execute(
        "INSERT OR REPLACE INTO files (path, size, mtime, offset, tail, session, ignored)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
        params![
            key,
            file.size as i64,
            file.mtime_ms,
            offset as i64,
            tail,
            session,
            ignored
        ],
    )?;
    Ok(())
}

fn tail_before(path: &Path, offset: u64) -> Result<i64> {
    let before = offset.min(TAIL_BYTES) as usize;
    let start = offset - before as u64;
    let mut bytes = vec![0; before];
    if path.extension().is_some_and(|e| e == "zst") {
        let mut all = Vec::new();
        ruzstd::decoding::StreamingDecoder::new(File::open(path)?)
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .read_to_end(&mut all)?;
        bytes.copy_from_slice(&all[start as usize..offset as usize]);
    } else {
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut bytes)?;
    }
    Ok(hash(&bytes))
}

struct Session {
    harness: Harness,
    row: Option<i64>,
    ignored: bool,
    id: Option<String>,
    cwd: Option<String>,
    remote: Option<String>,
    title: Option<String>,
    first_words: Option<String>,
    first_at: i64,
    last_at: i64,
    waiting: Vec<(harness::Kind, i64, String)>,
}

impl Session {
    fn take(&mut self, event: Event) {
        match event {
            Event::Ignore => {
                // Only a file's first line says this. A resumed or forked file
                // can repeat other sessions' headers further down.
                if self.id.is_none() && self.row.is_none() {
                    self.ignored = true;
                }
            }
            Event::Meta {
                id,
                cwd,
                remote,
                title,
            } => {
                // The first ID and folder are the session's own.
                self.id = self.id.take().or(id);
                self.cwd = self.cwd.take().or(cwd);
                self.remote = self.remote.take().or(remote);
                self.title = title.or(self.title.take());
            }
            Event::Message { kind, text, at } => {
                if at > 0 {
                    self.first_at = self.first_at.min(at);
                    self.last_at = self.last_at.max(at);
                }
                if kind == harness::Kind::User && self.first_words.is_none() {
                    self.first_words = Some(text::one_line(&text, TITLE_CHARS));
                }
                for part in text::chunks(&text, PASSAGE_BYTES) {
                    self.waiting.push((kind, at, part.to_string()));
                }
            }
        }
    }

    fn save(
        self,
        tx: &Connection,
        projects: &mut HashMap<String, project::Project>,
    ) -> Result<Option<i64>> {
        if self.ignored {
            return Ok(None);
        }
        let first_at = if self.first_at == i64::MAX {
            0
        } else {
            self.first_at
        };
        let row = match (self.row, &self.id, &self.cwd) {
            (Some(row), ..) => row,
            (None, Some(id), Some(cwd)) if !self.waiting.is_empty() => {
                let mut project = projects
                    .entry(cwd.clone())
                    .or_insert_with(|| project::resolve(Path::new(cwd)))
                    .clone();
                // Codex records the remote, which still works once the folder is gone.
                if let Some(remote) = &self.remote {
                    project.key.clone_from(remote);
                }
                let found: Option<i64> = tx
                    .query_row(
                        "SELECT id FROM sessions WHERE harness = ? AND native = ?",
                        params![self.harness.id(), id],
                        |r| r.get(0),
                    )
                    .optional()?;
                match found {
                    // The same session under another path, such as an archived one:
                    // this file has all of it.
                    Some(row) => {
                        tx.execute("DELETE FROM passages WHERE session = ?", [row])?;
                        row
                    }
                    None => {
                        tx.execute(
                            "INSERT INTO sessions
                               (harness, native, project, root, cwd, started, updated)
                             VALUES (?, ?, ?, ?, ?, ?, ?)",
                            params![
                                self.harness.id(),
                                id,
                                project.key,
                                project.root,
                                cwd,
                                first_at,
                                self.last_at
                            ],
                        )?;
                        tx.last_insert_rowid()
                    }
                }
            }
            _ => return Ok(None),
        };
        // The user's first words stand in until the harness gives a title.
        tx.execute(
            "UPDATE sessions SET title = coalesce(?1, title, ?2), updated = max(updated, ?3)
             WHERE id = ?4",
            params![self.title, self.first_words, self.last_at, row],
        )?;
        let mut insert = tx
            .prepare_cached("INSERT INTO passages (session, kind, at, text) VALUES (?, ?, ?, ?)")?;
        for (kind, at, text) in &self.waiting {
            insert.execute(params![row, kind.id(), at, text])?;
        }
        Ok(Some(row))
    }
}
