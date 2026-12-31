//! The relay: passes sealed records between engines, and cannot open any.
//!
//! It holds no key and no name of anything. It does see which engine reads and
//! writes which project under its made-up name, and the sizes and times of records.
//! Engines do not trust it: what it changes, moves or makes up does not open.
use crate::code::{random_hex, sha256_hex};
use crate::crypto;
use crate::http::{self, Body, Error, blocking};
use crate::paths::private_dir;
use crate::text::now;
use anyhow::{Context, Result};
use axum::extract::{DefaultBodyLimit, FromRequestParts, Path, Query, State};
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::routing::{get, post};
use axum::{Json, Router, body::Bytes};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// The largest record. Engines stay far below it.
pub const MAX_RECORD: usize = 4 * 1024 * 1024;
/// One answer holds about this much, or a single larger record.
const PAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_WRAPPED: usize = 400;
const MAX_NAME: usize = 1_000;
const MAX_EPOCHS: usize = 10_000;

// --- What engines and the relay say to each other --------------------------

#[derive(Serialize, Deserialize)]
pub struct Join {
    pub member: String,
    /// Needed the first time.
    pub invite: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Owner,
    Write,
    Read,
}

impl Role {
    fn id(self) -> &'static str {
        match self {
            Role::Owner => "owner",
            Role::Write => "write",
            Role::Read => "read",
        }
    }

    fn from_id(id: &str) -> Role {
        match id {
            "owner" => Role::Owner,
            "write" => Role::Write,
            _ => Role::Read,
        }
    }
}

/// A project as one engine may see it.
#[derive(Debug, Serialize, Deserialize)]
pub struct Shared {
    pub scope: String,
    pub owner: String,
    pub role: Role,
    /// The key that new records have to be sealed with.
    pub epoch: u32,
    /// The latest record: its place and ID.
    pub head: u64,
    pub head_id: String,
    pub keys: Vec<Wrapped>,
}

/// A key, readable by one engine.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Wrapped {
    pub epoch: u32,
    pub key: String,
}

#[derive(Serialize, Deserialize)]
pub struct NewScope {
    pub scope: String,
    /// 0, unless the relay lost the project and gets it back.
    pub epoch: u32,
    pub key: String,
}

#[derive(Serialize, Deserialize)]
pub struct NewPass {
    pub member: String,
    pub token_hash: String,
    pub role: Role,
    /// Sealed, for the owner's list.
    pub name: String,
    pub keys: Vec<Wrapped>,
}

#[derive(Serialize, Deserialize)]
pub struct Pass {
    pub member: String,
    pub role: Role,
    pub name: String,
    pub created: i64,
}

/// Takes passes back. Whoever is left gets a new key in the same step.
#[derive(Serialize, Deserialize)]
pub struct Withdraw {
    pub members: Vec<String>,
    pub epoch: u32,
    /// Exactly those who are left.
    pub left: Vec<Renewed>,
}

#[derive(Serialize, Deserialize)]
pub struct Renewed {
    pub member: String,
    pub key: String,
    pub name: String,
}

#[derive(Serialize, Deserialize)]
pub struct Added {
    pub seq: u64,
}

/// Records after this one. Its ID shows whether the relay still has the same past.
#[derive(Serialize, Deserialize)]
pub struct After {
    pub seq: u64,
    pub id: String,
}

/// Comes before each record in an answer, after its own length.
#[derive(Serialize, Deserialize)]
pub struct Head {
    pub seq: u64,
    pub id: String,
    pub author: String,
    pub size: usize,
}

/// Takes the records of an answer apart.
pub fn records(mut bytes: &[u8]) -> Result<Vec<(Head, &[u8])>> {
    let mut out = Vec::new();
    while !bytes.is_empty() {
        let cut = || anyhow::anyhow!("the relay's answer is cut short");
        let (size, rest) = bytes.split_first_chunk::<4>().ok_or_else(cut)?;
        let size = u32::from_be_bytes(*size) as usize;
        let (head, rest) = rest.split_at_checked(size).ok_or_else(cut)?;
        let head: Head = serde_json::from_slice(head).context("reading the relay's answer")?;
        let (record, rest) = rest.split_at_checked(head.size).ok_or_else(cut)?;
        out.push((head, record));
        bytes = rest;
    }
    Ok(out)
}

// --- Its database ----------------------------------------------------------

struct Relay {
    db: Mutex<Connection>,
}

/// Whoever asks, known by their token.
struct Member {
    id: String,
    /// A pass reads and writes what it was made for, and starts nothing.
    is_pass: bool,
}

fn no(status: StatusCode, why: &str) -> anyhow::Error {
    Error::new(status, why).into()
}

fn check(good: bool) -> Result<()> {
    if good {
        return Ok(());
    }
    Err(no(StatusCode::BAD_REQUEST, "the request makes no sense"))
}

fn is_hex(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_wrapped(key: &str) -> bool {
    key.len() <= MAX_WRAPPED && is_hex(key, key.len())
}

impl Relay {
    fn open(data: &std::path::Path) -> Result<Relay> {
        private_dir(data)?;
        let path = data.join("relay.db");
        let db = Connection::open(&path).with_context(|| format!("opening {}", path.display()))?;
        db.busy_timeout(Duration::from_secs(10))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "NORMAL")?;
        db.pragma_update(None, "foreign_keys", true)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS members (
               id      TEXT PRIMARY KEY,      -- the engine's public key
               token   TEXT NOT NULL UNIQUE,  -- a hash of it
               parent  TEXT,                  -- who made this pass
               created INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, created INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS scopes (
               id      TEXT PRIMARY KEY,
               owner   TEXT NOT NULL,
               epoch   INTEGER NOT NULL,
               created INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS readers (
               scope   TEXT NOT NULL REFERENCES scopes (id),
               member  TEXT NOT NULL REFERENCES members (id),
               role    TEXT NOT NULL,
               name    TEXT NOT NULL,         -- sealed
               created INTEGER NOT NULL,
               PRIMARY KEY (scope, member)
             );
             CREATE INDEX IF NOT EXISTS readers_member ON readers (member);
             CREATE TABLE IF NOT EXISTS keys (
               scope TEXT NOT NULL, member TEXT NOT NULL, epoch INTEGER NOT NULL,
               key   TEXT NOT NULL,
               PRIMARY KEY (scope, member, epoch),
               FOREIGN KEY (scope, member) REFERENCES readers (scope, member) ON DELETE CASCADE
             );
             CREATE TABLE IF NOT EXISTS records (
               scope   TEXT NOT NULL REFERENCES scopes (id),
               seq     INTEGER NOT NULL,
               id      TEXT NOT NULL,
               author  TEXT NOT NULL,
               created INTEGER NOT NULL,
               data    BLOB NOT NULL,
               PRIMARY KEY (scope, seq),
               UNIQUE (scope, id)
             );",
        )?;
        Ok(Relay { db: Mutex::new(db) })
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn change<T>(&self, work: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let mut db = self.db();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = work(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    fn invite(&self) -> Result<String> {
        let invite = format!("loreinvite_{}", random_hex::<32>()?);
        self.db().execute(
            "INSERT INTO invites (hash, created) VALUES (?, ?)",
            params![sha256_hex(invite.as_bytes()), now()],
        )?;
        Ok(invite)
    }

    fn find(&self, token: &str) -> Result<Option<Member>> {
        Ok(self
            .db()
            .prepare_cached("SELECT id, parent IS NOT NULL FROM members WHERE token = ?")?
            .query_row([sha256_hex(token.as_bytes())], |r| {
                Ok(Member {
                    id: r.get(0)?,
                    is_pass: r.get(1)?,
                })
            })
            .optional()?)
    }

    fn join(&self, token: &str, join: &Join) -> Result<()> {
        check(is_hex(&join.member, 64) && is_hex(token, 64))?;
        if let Some(member) = self.find(token)? {
            return check(member.id == join.member);
        }
        self.change(|tx| {
            let invited = match &join.invite {
                Some(invite) => tx.execute(
                    "DELETE FROM invites WHERE hash = ?",
                    [sha256_hex(invite.trim().as_bytes())],
                )?,
                None => 0,
            };
            if invited == 0 {
                return Err(no(
                    StatusCode::FORBIDDEN,
                    "this relay does not know you yet, so it needs an unused invite",
                ));
            }
            let added = tx.execute(
                "INSERT OR IGNORE INTO members (id, token, created) VALUES (?, ?, ?)",
                params![join.member, sha256_hex(token.as_bytes()), now()],
            )?;
            check(added == 1)
        })
    }

    fn shared(&self, member: &str, scope: Option<&str>) -> Result<Vec<Shared>> {
        let db = self.db();
        let mut keys = db.prepare_cached(
            "SELECT epoch, key FROM keys WHERE scope = ? AND member = ? ORDER BY epoch",
        )?;
        let mut last = db.prepare_cached(
            "SELECT seq, id FROM records WHERE scope = ? ORDER BY seq DESC LIMIT 1",
        )?;
        let mut out = db
            .prepare_cached(
                "SELECT s.id, s.owner, r.role, s.epoch
                 FROM readers r JOIN scopes s ON s.id = r.scope
                 WHERE r.member = ?1 AND (?2 IS NULL OR s.id = ?2) ORDER BY s.created, s.id",
            )?
            .query_map(params![member, scope], |r| {
                Ok(Shared {
                    scope: r.get(0)?,
                    owner: r.get(1)?,
                    role: Role::from_id(r.get_ref(2)?.as_str()?),
                    epoch: r.get(3)?,
                    head: 0,
                    head_id: String::new(),
                    keys: Vec::new(),
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for s in &mut out {
            s.keys = keys
                .query_map(params![s.scope, member], |r| {
                    Ok(Wrapped {
                        epoch: r.get(0)?,
                        key: r.get(1)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            let head = last
                .query_row([&s.scope], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            (s.head, s.head_id) = head.unwrap_or_default();
        }
        Ok(out)
    }

    /// The first one to come makes the key. Others with the same code get that one.
    fn start(&self, member: &Member, new: &NewScope) -> Result<Shared> {
        check(is_hex(&new.scope, 32) && is_wrapped(&new.key))?;
        if member.is_pass {
            return Err(no(
                StatusCode::FORBIDDEN,
                "a pass is for one project and cannot add others",
            ));
        }
        self.change(|tx| {
            let added = tx.execute(
                "INSERT OR IGNORE INTO scopes (id, owner, epoch, created) VALUES (?, ?, ?, ?)",
                params![new.scope, member.id, new.epoch, now()],
            )?;
            if added == 1 {
                add_reader(tx, &new.scope, &member.id, Role::Owner, "")?;
                add_key(tx, &new.scope, &member.id, new.epoch, &new.key)?;
            }
            owned(tx, &new.scope, &member.id).map(drop)
        })?;
        let mut shared = self.shared(&member.id, Some(&new.scope))?;
        shared.pop().context("the project is gone")
    }

    fn append(&self, member: &str, scope: &str, id: &str, data: &[u8]) -> Result<Added> {
        check(is_hex(id, 32))?;
        let epoch = crypto::epoch_of(data).or_else(|_| check(false).map(|()| 0))?;
        self.change(|tx| {
            let (role, now_epoch) = access(tx, scope, member)?;
            if role == Role::Read {
                return Err(no(StatusCode::FORBIDDEN, "this pass can only read"));
            }
            if epoch != now_epoch {
                return Err(no(StatusCode::CONFLICT, "the project has a new key"));
            }
            let seq = tx.query_row(
                "INSERT INTO records (scope, seq, id, author, created, data)
                 VALUES (?1, (SELECT coalesce(max(seq), 0) + 1 FROM records WHERE scope = ?1),
                         ?2, ?3, ?4, ?5)
                 ON CONFLICT DO NOTHING RETURNING seq",
                params![scope, id, member, now(), data],
                |r| r.get(0),
            );
            let taken = || no(StatusCode::BAD_REQUEST, "there already is such a record");
            Ok(Added {
                seq: seq.optional()?.ok_or_else(taken)?,
            })
        })
    }

    fn after(&self, member: &str, scope: &str, after: &After) -> Result<Vec<u8>> {
        let db = self.db();
        access(&db, scope, member)?;
        if after.seq > 0 {
            let known = db
                .prepare_cached("SELECT 1 FROM records WHERE scope = ? AND seq = ? AND id = ?")?
                .exists(params![scope, after.seq, after.id])?;
            if !known {
                return Err(no(
                    StatusCode::GONE,
                    "this relay lost records, or never had them",
                ));
            }
        }
        let mut next = db.prepare_cached(
            "SELECT seq, id, author, data FROM records WHERE scope = ? AND seq > ? ORDER BY seq",
        )?;
        let mut rows = next.query(params![scope, after.seq])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let data = r.get_ref(3)?.as_blob()?;
            if !out.is_empty() && out.len() + data.len() > PAGE_BYTES {
                break;
            }
            let head = serde_json::to_vec(&Head {
                seq: r.get(0)?,
                id: r.get(1)?,
                author: r.get(2)?,
                size: data.len(),
            })?;
            out.extend((head.len() as u32).to_be_bytes());
            out.extend(head);
            out.extend(data);
        }
        Ok(out)
    }

    fn passes(&self, owner: &str, scope: &str) -> Result<Vec<Pass>> {
        let db = self.db();
        owned(&db, scope, owner)?;
        Ok(db
            .prepare_cached(
                "SELECT member, role, name, created FROM readers
                 WHERE scope = ? AND member <> ? ORDER BY created, member",
            )?
            .query_map([scope, owner], |r| {
                Ok(Pass {
                    member: r.get(0)?,
                    role: Role::from_id(r.get_ref(1)?.as_str()?),
                    name: r.get(2)?,
                    created: r.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    fn add_pass(&self, owner: &str, scope: &str, pass: &NewPass) -> Result<()> {
        check(
            is_hex(&pass.member, 64)
                && is_hex(&pass.token_hash, 64)
                && pass.role != Role::Owner
                && pass.name.len() <= MAX_NAME
                && pass.keys.len() <= MAX_EPOCHS
                && pass.keys.iter().all(|k| is_wrapped(&k.key)),
        )?;
        self.change(|tx| {
            let epoch = owned(tx, scope, owner)?;
            // Made with an older key, it could not read what comes next.
            if !pass.keys.iter().any(|k| k.epoch == epoch) {
                return Err(no(StatusCode::CONFLICT, "the project has a new key"));
            }
            let added = tx.execute(
                "INSERT OR IGNORE INTO members (id, token, parent, created) VALUES (?, ?, ?, ?)",
                params![pass.member, pass.token_hash, owner, now()],
            )?;
            check(added == 1)?;
            add_reader(tx, scope, &pass.member, pass.role, &pass.name)?;
            for k in &pass.keys {
                add_key(tx, scope, &pass.member, k.epoch, &k.key)?;
            }
            Ok(())
        })
    }

    fn withdraw(&self, owner: &str, scope: &str, ask: &Withdraw) -> Result<()> {
        check(
            !ask.members.is_empty()
                && !ask.members.iter().any(|m| m == owner)
                && ask
                    .left
                    .iter()
                    .all(|l| is_wrapped(&l.key) && l.name.len() <= MAX_NAME),
        )?;
        self.change(|tx| {
            let epoch = owned(tx, scope, owner)?;
            for member in &ask.members {
                let gone = tx.execute(
                    "DELETE FROM readers WHERE scope = ? AND member = ?",
                    [scope, member],
                )?;
                if gone == 0 {
                    return Err(no(StatusCode::NOT_FOUND, "there is no such pass"));
                }
                tx.execute("DELETE FROM members WHERE id = ?", [member])?;
            }
            let mut left: Vec<String> = tx
                .prepare_cached("SELECT member FROM readers WHERE scope = ?")?
                .query_map([scope], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            let mut given: Vec<&String> = ask.left.iter().map(|l| &l.member).collect();
            left.sort();
            given.sort();
            if ask.epoch <= epoch || !left.iter().eq(given) {
                return Err(no(StatusCode::CONFLICT, "the project has changed"));
            }
            tx.execute(
                "UPDATE scopes SET epoch = ? WHERE id = ?",
                params![ask.epoch, scope],
            )?;
            for l in &ask.left {
                add_key(tx, scope, &l.member, ask.epoch, &l.key)?;
                tx.execute(
                    "UPDATE readers SET name = ? WHERE scope = ? AND member = ?",
                    [&l.name, scope, &l.member],
                )?;
            }
            Ok(())
        })
    }
}

/// What someone may do with a project, and its current key. Whoever may do nothing
/// is not told whether it exists.
fn access(db: &Connection, scope: &str, member: &str) -> Result<(Role, u32)> {
    db.prepare_cached(
        "SELECT r.role, s.epoch FROM readers r JOIN scopes s ON s.id = r.scope
         WHERE r.scope = ? AND r.member = ?",
    )?
    .query_row([scope, member], |r| {
        Ok((Role::from_id(r.get_ref(0)?.as_str()?), r.get(1)?))
    })
    .optional()?
    .ok_or_else(|| no(StatusCode::NOT_FOUND, "there is no such project for you"))
}

fn owned(db: &Connection, scope: &str, member: &str) -> Result<u32> {
    match access(db, scope, member)? {
        (Role::Owner, epoch) => Ok(epoch),
        _ => Err(no(StatusCode::FORBIDDEN, "only the owner can do that")),
    }
}

fn add_reader(tx: &Transaction, scope: &str, member: &str, role: Role, name: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO readers (scope, member, role, name, created) VALUES (?, ?, ?, ?, ?)",
        params![scope, member, role.id(), name, now()],
    )?;
    Ok(())
}

fn add_key(tx: &Transaction, scope: &str, member: &str, epoch: u32, key: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO keys (scope, member, epoch, key) VALUES (?, ?, ?, ?)",
        params![scope, member, epoch, key],
    )?;
    Ok(())
}

// --- Requests --------------------------------------------------------------

type App = Arc<Relay>;

/// Comes first in every handler, so a stranger's body is not even read.
impl FromRequestParts<App> for Member {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Member, Error> {
        let token = http::token(&parts.headers)?.to_string();
        let app = app.clone();
        let member = blocking(move || app.find(&token)).await?;
        member.ok_or_else(Error::unknown)
    }
}

struct Token(String);

impl FromRequestParts<App> for Token {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, _: &App) -> Result<Token, Error> {
        Ok(Token(http::token(&parts.headers)?.to_string()))
    }
}

type Answer<T> = Result<Json<T>, Error>;

async fn join(State(app): State<App>, Token(token): Token, Body(ask): Body<Join>) -> Answer<()> {
    Ok(Json(blocking(move || app.join(&token, &ask)).await?))
}

async fn shared(State(app): State<App>, me: Member) -> Answer<Vec<Shared>> {
    Ok(Json(blocking(move || app.shared(&me.id, None)).await?))
}

async fn start(State(app): State<App>, me: Member, Body(new): Body<NewScope>) -> Answer<Shared> {
    Ok(Json(blocking(move || app.start(&me, &new)).await?))
}

async fn append(
    State(app): State<App>,
    me: Member,
    Path((scope, id)): Path<(String, String)>,
    data: Bytes,
) -> Answer<Added> {
    Ok(Json(
        blocking(move || app.append(&me.id, &scope, &id, &data)).await?,
    ))
}

async fn after(
    State(app): State<App>,
    me: Member,
    Path(scope): Path<String>,
    Query(ask): Query<After>,
) -> Result<Vec<u8>, Error> {
    Ok(blocking(move || app.after(&me.id, &scope, &ask)).await?)
}

async fn passes(
    State(app): State<App>,
    me: Member,
    Path(scope): Path<String>,
) -> Answer<Vec<Pass>> {
    Ok(Json(blocking(move || app.passes(&me.id, &scope)).await?))
}

async fn add_pass(
    State(app): State<App>,
    me: Member,
    Path(scope): Path<String>,
    Body(pass): Body<NewPass>,
) -> Answer<()> {
    Ok(Json(
        blocking(move || app.add_pass(&me.id, &scope, &pass)).await?,
    ))
}

async fn withdraw(
    State(app): State<App>,
    me: Member,
    Path(scope): Path<String>,
    Body(ask): Body<Withdraw>,
) -> Answer<()> {
    Ok(Json(
        blocking(move || app.withdraw(&me.id, &scope, &ask)).await?,
    ))
}

fn router(app: App) -> Router {
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/relay/v1/join", post(join))
        .route("/relay/v1/scopes", get(shared).post(start))
        .route("/relay/v1/scopes/{scope}/records", get(after))
        .route("/relay/v1/scopes/{scope}/records/{id}", post(append))
        .route(
            "/relay/v1/scopes/{scope}/passes",
            get(passes).post(add_pass),
        )
        .route("/relay/v1/scopes/{scope}/withdraw", post(withdraw))
        .layer(DefaultBodyLimit::max(MAX_RECORD))
        .with_state(app)
}

pub fn serve(data: &std::path::Path, listen: SocketAddr) -> Result<()> {
    let relay = Arc::new(Relay::open(data)?);
    http::serve(
        listen,
        || router(relay),
        |at| {
            println!("Relay on http://{at}");
            println!("Data: {} (sealed records only)", data.display());
        },
    )
}

pub fn invite(data: &std::path::Path) -> Result<String> {
    Relay::open(data)?.invite()
}
