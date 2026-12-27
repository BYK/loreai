//! Sends new lines of session files to the server.
//!
//! Only passages travel, not the files. The server ignores what it has, so losing
//! the notes kept here costs time and nothing else.
use crate::client::{Client, Login};
use crate::code::sha256_hex;
use crate::harness::{self, Event, Harness, Kind, SessionFile};
use crate::project::{self, Project};
use crate::wire::{Passage, SessionPart};
use crate::{paths, text};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File, TryLockError};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const PASSAGE_BYTES: usize = 3000;
const OPENING_CHARS: usize = 80;
/// One request holds about this much text.
const UPLOAD_BYTES: usize = 512 * 1024;
/// So much before the place where we stopped has to be the same next time.
const TAIL_BYTES: usize = 256;

#[derive(Default, Serialize, Deserialize)]
struct Notes {
    files: HashMap<String, Cursor>,
    /// Which project a folder was, for when it is gone.
    folders: HashMap<String, Project>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Cursor {
    size: u64,
    mtime: i64,
    /// Bytes already sent, always at the start of a line.
    offset: u64,
    tail: String,
    session: Known,
}

/// What the lines before the cursor said about the session.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Known {
    id: Option<String>,
    cwd: Option<String>,
    remote: Option<String>,
    title: Option<String>,
    opening: Option<String>,
    ignored: bool,
    /// Whether the server has any of it.
    sent: bool,
}

#[derive(Debug, Default, PartialEq)]
pub struct Outcome {
    /// Session files that had something new.
    pub files: usize,
    pub added: usize,
    /// Files that were not reached before the deadline.
    pub left: usize,
    pub failed: usize,
}

/// Sends what is new, newest sessions first. `account` is the server's ID for the
/// account. Returns `None` when another process on this device is at it, and still is
/// at the time in `wait`.
pub fn run(
    client: &Client,
    login: &Login,
    account: &str,
    wait: Option<Instant>,
    deadline: Option<Instant>,
    mut progress: impl FnMut(usize, usize),
) -> Result<Option<Outcome>> {
    let dir = paths::data_dir();
    paths::private_dir(&dir)?;
    let lock = File::create(dir.join("sync.lock"))?;
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) => {
                if wait.is_none_or(|w| Instant::now() >= w) {
                    return Ok(None);
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(TryLockError::Error(why)) => return Err(why).context("locking the sync"),
        }
    }
    let path = notes_path(account);
    let saved = fs::read_to_string(&path).ok();
    let notes = saved.and_then(|t| serde_json::from_str::<Notes>(&t).ok());
    let mut sync = Sync {
        client,
        device: &login.device,
        path,
        notes: notes.unwrap_or_default(),
        batch: Batch::default(),
        projects: HashMap::new(),
        added: 0,
    };
    let mut out = Outcome::default();
    let files = harness::session_files();
    let stale: Vec<&SessionFile> = files
        .iter()
        .filter(|f| {
            let known = sync.notes.files.get(&key(&f.path));
            known.is_none_or(|c| (c.size, c.mtime) != (f.size, f.mtime_ms))
        })
        .collect();
    for (done, file) in stale.iter().enumerate() {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            out.left = stale.len() - done;
            break;
        }
        match sync.file(file, deadline) {
            Ok(true) => out.files += 1,
            Ok(false) => {
                out.left = stale.len() - done;
                break;
            }
            // One unreadable file must not hide the rest.
            Err(Trouble::File) => out.failed += 1,
            Err(Trouble::Server(why)) => return Err(why),
        }
        progress(done + 1, stale.len());
    }
    sync.flush()?;
    out.added = sync.added;
    Ok(Some(out))
}

/// Every account has its own notes. Agents that still use an earlier sign-in would
/// otherwise make this device send everything again and again.
fn notes_path(account: &str) -> PathBuf {
    let account: String = account
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect();
    paths::data_dir().join(format!("sent-{account}.json"))
}

/// Forgets how far each file was sent.
pub fn forget(account: &str) -> Result<()> {
    match fs::remove_file(notes_path(account)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

enum Trouble {
    File,
    Server(anyhow::Error),
}

impl From<std::io::Error> for Trouble {
    fn from(_: std::io::Error) -> Trouble {
        Trouble::File
    }
}

/// Compressing a file keeps its name, so it is not sent again.
fn key(path: &Path) -> String {
    let path = path.to_string_lossy();
    path.strip_suffix(".zst").unwrap_or(&path).to_string()
}

#[derive(Default)]
struct Batch {
    parts: Vec<SessionPart>,
    bytes: usize,
    /// Saved once the server has the parts.
    cursors: Vec<(String, Cursor)>,
}

struct Sync<'a> {
    client: &'a Client,
    device: &'a str,
    path: PathBuf,
    notes: Notes,
    batch: Batch,
    projects: HashMap<String, Project>,
    added: usize,
}

impl Sync<'_> {
    /// Returns whether it got to the end of the file before the deadline.
    fn file(&mut self, file: &SessionFile, deadline: Option<Instant>) -> Result<bool, Trouble> {
        let key = key(&file.path);
        let from = self.notes.files.get(&key).cloned().unwrap_or_default();
        let (mut lines, mut cursor) = match open_at(&file.path, &from)? {
            Some(lines) => (lines, from),
            // Rewritten, so read it from the start. The server keeps what the file
            // no longer has, since that is what people look for later.
            None => {
                let fresh = Cursor::default();
                (open_at(&file.path, &fresh)?.ok_or(Trouble::File)?, fresh)
            }
        };
        let start = cursor.clone();
        let mut passages = Vec::new();
        let mut line = Vec::new();
        let mut done = true;
        while !cursor.session.ignored {
            // One file can be hundreds of megabytes, and somebody may be waiting.
            if cursor.session.is_known() && deadline.is_some_and(|d| Instant::now() >= d) {
                done = false;
                break;
            }
            line.clear();
            lines.read_until(b'\n', &mut line)?;
            // The last line may still be being written.
            if line.last() != Some(&b'\n') {
                break;
            }
            cursor.offset += line.len() as u64;
            lines.remember(&line);
            if let Ok(line) = serde_json::from_slice::<Value>(&line) {
                for event in harness::parse_line(file.harness, &line) {
                    cursor.session.take(event, start.offset == 0, &mut passages);
                }
            }
            let size: usize = passages.iter().map(size_of_passage).sum();
            if self.batch.bytes + size >= UPLOAD_BYTES && cursor.session.is_known() {
                (cursor.size, cursor.mtime) = (0, 0);
                cursor.tail = lines.tail_hash();
                cursor.session.sent = true;
                self.push(file.harness, &cursor, &mut passages);
                self.batch.cursors.push((key.clone(), cursor.clone()));
                self.flush().map_err(Trouble::Server)?;
            }
        }
        if cursor.session.is_known() || cursor.session.ignored {
            cursor.tail = lines.tail_hash();
            cursor.session.sent |= !passages.is_empty();
            self.push(file.harness, &cursor, &mut passages);
        } else {
            // Until the session has an ID and a folder, start over next time.
            cursor = Cursor::default();
        }
        // No file has this size and time, so the rest still counts as new.
        (cursor.size, cursor.mtime) = if done {
            (file.size, file.mtime_ms)
        } else {
            (0, 0)
        };
        self.batch.cursors.push((key, cursor));
        Ok(done)
    }

    fn push(&mut self, harness: Harness, cursor: &Cursor, passages: &mut Vec<Passage>) {
        let known = &cursor.session;
        let (Some(id), Some(cwd)) = (&known.id, &known.cwd) else {
            return;
        };
        // A new title goes without passages, but only for a session the server has.
        if known.ignored || !known.sent {
            return;
        }
        let mut project = self.project(cwd);
        // Codex records the remote, which still works once the folder is gone.
        if let Some(remote) = &known.remote {
            project.key.clone_from(remote);
        }
        self.batch.bytes += passages.iter().map(size_of_passage).sum::<usize>();
        self.batch.parts.push(SessionPart {
            harness: harness.id().into(),
            native: id.clone(),
            project: project.key,
            root: project.root,
            cwd: cwd.clone(),
            title: known.title.clone(),
            opening: known.opening.clone(),
            passages: std::mem::take(passages),
        });
    }

    fn flush(&mut self) -> Result<()> {
        let batch = std::mem::take(&mut self.batch);
        if batch.cursors.is_empty() {
            return Ok(());
        }
        if !batch.parts.is_empty() {
            self.added += self.client.upload(batch.parts)?;
        }
        self.notes.files.extend(batch.cursors);
        paths::write_private(&self.path, &serde_json::to_string(&self.notes)?)
    }

    /// Worktrees and repositories get deleted, so what a folder was while it was
    /// there is kept.
    fn project(&mut self, cwd: &str) -> Project {
        if let Some(project) = self.projects.get(cwd) {
            return project.clone();
        }
        let path = Path::new(cwd);
        let project = match self.notes.folders.get(cwd) {
            Some(known) if !path.exists() => known.clone(),
            _ => {
                let project = project::resolve(path).on(self.device);
                if path.exists() {
                    self.notes.folders.insert(cwd.into(), project.clone());
                }
                project
            }
        };
        self.projects.insert(cwd.into(), project.clone());
        project
    }
}

fn size_of_passage(passage: &Passage) -> usize {
    passage.text.len() + 64
}

impl Known {
    fn is_known(&self) -> bool {
        self.id.is_some() && self.cwd.is_some()
    }

    fn take(&mut self, event: Event, from_start: bool, out: &mut Vec<Passage>) {
        match event {
            Event::Ignore => {
                // Only a file's first line says this. A resumed or forked file
                // can repeat other sessions' headers further down.
                if self.id.is_none() && from_start {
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
                if kind == Kind::User && self.opening.is_none() {
                    self.opening = Some(text::one_line(&text, OPENING_CHARS));
                }
                out.extend(
                    text::chunks(&text, PASSAGE_BYTES)
                        .into_iter()
                        .map(|part| Passage {
                            kind,
                            at,
                            text: part.to_string(),
                        }),
                );
            }
        }
    }
}

/// A session file, read from where we stopped.
struct Lines {
    from: Box<dyn BufRead>,
    /// The last bytes before the current place.
    tail: Vec<u8>,
}

impl std::ops::Deref for Lines {
    type Target = Box<dyn BufRead>;
    fn deref(&self) -> &Self::Target {
        &self.from
    }
}

impl std::ops::DerefMut for Lines {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.from
    }
}

impl Lines {
    fn remember(&mut self, line: &[u8]) {
        self.tail
            .extend_from_slice(&line[line.len().saturating_sub(TAIL_BYTES)..]);
        let extra = self.tail.len().saturating_sub(TAIL_BYTES);
        self.tail.drain(..extra);
    }

    fn tail_hash(&self) -> String {
        sha256_hex(&self.tail)
    }
}

/// Returns `None` when what is before the cursor is not what we sent, which means
/// that the file was rewritten.
fn open_at(path: &Path, cursor: &Cursor) -> std::io::Result<Option<Lines>> {
    let before = cursor.offset.min(TAIL_BYTES as u64);
    let start = cursor.offset - before;
    let mut file = File::open(path)?;
    let mut from: Box<dyn BufRead> = if path.extension().is_some_and(|e| e == "zst") {
        let decoder = ruzstd::decoding::StreamingDecoder::new(file)
            .map_err(|e| std::io::Error::other(e.to_string()))?;
        let mut from = BufReader::new(decoder);
        std::io::copy(&mut (&mut from).take(start), &mut std::io::sink())?;
        Box::new(from)
    } else {
        file.seek(SeekFrom::Start(start))?;
        Box::new(BufReader::with_capacity(64 * 1024, file))
    };
    let mut tail = Vec::new();
    (&mut from).take(before).read_to_end(&mut tail)?;
    let lines = Lines { from, tail };
    let same = cursor.offset == 0 || lines.tail_hash() == cursor.tail;
    Ok(same.then_some(lines))
}
