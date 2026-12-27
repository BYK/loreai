//! The memory server: accounts, their encrypted stores, and recall over HTTP.
//!
//! A store is open only while its account is in use. The key arrives with each
//! request, so after a restart nothing can be read until a client comes back.
pub mod accounts;
mod embed;
mod exchange;
mod search;
mod store;
mod vectors;

use crate::code::sha256_hex;
use crate::http::{self, Body, Error, blocking};
use crate::text::plural;
use crate::wire::{
    KEY_HEADER, LinkRequest, Linked, PassRequest, Read, Recall, Scope, Status, StatusRequest,
    Synced, Text, Upload, Uploaded,
};
use accounts::Accounts;
use anyhow::Result;
use axum::extract::{DefaultBodyLimit, FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use embed::{BATCH_BYTES, BATCH_COUNT, Embedder};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use store::{Store, Waiting, WrongKey};
use tokio::sync::{Semaphore, watch};

const MAX_BODY: usize = 32 * 1024 * 1024;
const MAX_LIMIT: usize = 20;
/// Longer questions are cut. Nobody types this much.
const MAX_QUERY_CHARS: usize = 4_000;
/// A store that nobody used for this long is closed, and its key forgotten.
const IDLE: Duration = Duration::from_secs(5 * 60);
const SWEEP: Duration = Duration::from_secs(30);
/// How long an answer waits for a round with the relay.
const ROUND: Duration = Duration::from_secs(15);
/// Embedding requests at once, over all accounts.
const EMBED_AT_ONCE: usize = 4;
/// After this many failures in a row, wait for the account's next request.
const EMBED_TRIES: u32 = 6;

struct Server {
    accounts: Accounts,
    embedder: Option<Embedder>,
    embed_gate: Semaphore,
    open: Mutex<HashMap<String, Slot>>,
}

/// The lock is held while a store opens, so it cannot be opened twice.
type Slot = Arc<tokio::sync::Mutex<Option<Open>>>;

struct Open {
    memory: Arc<Memory>,
    used: Instant,
}

struct Memory {
    store: Store,
    embedding: AtomicBool,
    /// Held by whoever talks to the relay.
    relay: tokio::sync::Mutex<()>,
    round: watch::Sender<Synced>,
}

type App = Arc<Server>;

// --- Accounts and stores ---------------------------------------------------

/// The memory of whoever asks. Handlers take this first, so that nothing of a
/// stranger's request is read but its headers.
struct Mine(Arc<Memory>);

impl FromRequestParts<App> for Mine {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Mine, Error> {
        Ok(Mine(enter(app, &parts.headers).await?))
    }
}

async fn enter(app: &App, headers: &HeaderMap) -> Result<Arc<Memory>, Error> {
    let hash = sha256_hex(http::token(headers)?.as_bytes());
    let key = http::text(headers, KEY_HEADER)
        .ok_or_else(Error::unknown)?
        .to_string();
    let id = {
        let app = app.clone();
        blocking(move || app.accounts.find(&hash)).await?
    };
    let id = id.ok_or_else(Error::unknown)?;
    let slot = {
        let mut open = app.open.lock().unwrap_or_else(|e| e.into_inner());
        open.entry(id.clone()).or_default().clone()
    };
    let mut slot = slot.lock().await;
    if let Some(open) = slot.as_mut() {
        if !open.memory.store.opens_with(&key) {
            return Err(wrong_key());
        }
        open.used = Instant::now();
        return Ok(open.memory.clone());
    }
    let store = {
        let app = app.clone();
        blocking(move || {
            let model = app.embedder.as_ref().map(Embedder::name);
            Store::open(&app.accounts.store_dir(&id), &id, &key, model.as_deref())
        })
        .await
        .map_err(|why| {
            if why.is::<WrongKey>() {
                wrong_key()
            } else {
                why.into()
            }
        })?
    };
    let memory = Arc::new(Memory {
        store,
        embedding: AtomicBool::new(false),
        relay: tokio::sync::Mutex::default(),
        round: watch::Sender::default(),
    });
    *slot = Some(Open {
        memory: memory.clone(),
        used: Instant::now(),
    });
    Ok(memory)
}

fn wrong_key() -> Error {
    Error(StatusCode::FORBIDDEN, WrongKey.to_string())
}

/// Closes stores that nobody uses, so their keys and indexes leave memory.
async fn sweep(app: App, idle: Duration, every: Duration) {
    loop {
        tokio::time::sleep(every).await;
        let slots: Vec<Slot> = {
            let open = app.open.lock().unwrap_or_else(|e| e.into_inner());
            open.values().cloned().collect()
        };
        for slot in slots {
            let Ok(mut slot) = slot.try_lock() else {
                continue;
            };
            let unused = |o: &Open| o.used.elapsed() >= idle && Arc::strong_count(&o.memory) == 1;
            if slot.as_ref().is_some_and(unused) {
                let closed = slot.take();
                let _ = tokio::task::spawn_blocking(move || drop(closed)).await;
            }
        }
    }
}

// --- Embedding in the background -------------------------------------------

/// Makes sure that waiting passages get their vectors. Cheap when there are none.
fn embed_waiting(app: &App, memory: &Arc<Memory>) {
    if app.embedder.is_none() || memory.embedding.swap(true, Ordering::AcqRel) {
        return;
    }
    let (app, memory) = (app.clone(), memory.clone());
    tokio::spawn(async move {
        loop {
            let done = embed_all(&app, &memory).await;
            memory.embedding.store(false, Ordering::Release);
            // Something may have come in just before the flag went down.
            let more = done && {
                let memory = memory.clone();
                blocking(move || Ok(!memory.store.waiting(1, 1)?.is_empty()))
                    .await
                    .unwrap_or(false)
            };
            if !more || memory.embedding.swap(true, Ordering::AcqRel) {
                return;
            }
        }
    });
}

/// Returns whether it got to the end.
async fn embed_all(app: &App, memory: &Arc<Memory>) -> bool {
    let mut failures = 0;
    loop {
        if let Some(pause) = app.embedder.as_ref().and_then(Embedder::pause_left) {
            tokio::time::sleep(pause).await;
        }
        let Ok(turn) = app.embed_gate.acquire().await else {
            return false;
        };
        let step = {
            let (app, memory) = (app.clone(), memory.clone());
            blocking(move || embed_batch(&app, &memory.store)).await
        };
        drop(turn);
        match step {
            Ok(0) => return true,
            Ok(_) => failures = 0,
            Err(why) => {
                failures += 1;
                if failures == 1 {
                    eprintln!("embedding stopped, will try again: {why:#}");
                }
                if failures == EMBED_TRIES {
                    return false;
                }
            }
        }
    }
}

/// Embeds one batch and returns how many passages no longer wait.
fn embed_batch(app: &Server, store: &Store) -> Result<usize> {
    let Some(embedder) = &app.embedder else {
        return Ok(0);
    };
    let batch = store.waiting(BATCH_COUNT, BATCH_BYTES)?;
    let count = batch.len();
    let mut todo: Vec<&[Waiting]> = vec![&batch];
    while let Some(part) = todo.pop() {
        if part.is_empty() {
            continue;
        }
        let texts: Vec<&str> = part.iter().map(|w| w.text.as_str()).collect();
        match embedder.documents(&texts) {
            Ok(vectors) => {
                let done: Vec<_> = part.iter().map(|w| w.id).zip(vectors).collect();
                store.embedded(&done)?;
            }
            // One odd passage must not hold up the others, so look for it.
            Err(embed::Failure::Refused(_)) if part.len() > 1 => {
                let (a, b) = part.split_at(part.len() / 2);
                todo.extend([a, b]);
            }
            Err(embed::Failure::Refused(status)) => {
                // A wrong setting refuses everything, and then nothing is skipped.
                if embedder
                    .documents(&["Does this server take any text at all?"])
                    .is_err()
                {
                    anyhow::bail!("the embedder refuses all text (HTTP {status})");
                }
                store.skip(part[0].id)?;
            }
            Err(embed::Failure::Down(why)) => anyhow::bail!("{why}"),
        }
    }
    Ok(count)
}

// --- Requests --------------------------------------------------------------

async fn upload(
    State(app): State<App>,
    Mine(memory): Mine,
    Body(upload): Body<Upload>,
) -> Result<Json<Uploaded>, Error> {
    let added = {
        let memory = memory.clone();
        blocking(move || memory.store.add(&upload.sessions)).await?
    };
    embed_waiting(&app, &memory);
    Ok(Json(Uploaded { added }))
}

async fn recall(
    State(app): State<App>,
    Mine(memory): Mine,
    Body(mut recall): Body<Recall>,
) -> Result<Json<Text>, Error> {
    embed_waiting(&app, &memory);
    recall.limit = recall.limit.clamp(1, MAX_LIMIT);
    recall.query = recall.query.chars().take(MAX_QUERY_CHARS).collect();
    let text = blocking(move || {
        let meaning = app.embedder.as_ref().and_then(|e| e.query(&recall.query));
        let db = memory.store.reader();
        let hits = search::search(&memory.store, &db, &recall, meaning.as_ref())?;
        // By meaning, something always is the closest, so this asks for words only.
        let elsewhere = hits.is_empty() && recall.scope == Scope::Project && {
            let all = Recall {
                scope: Scope::All,
                ..recall.clone()
            };
            !search::search(&memory.store, &db, &all, None)?.is_empty()
        };
        search::render(&recall, &hits, elsewhere)
    })
    .await?;
    Ok(Json(Text { text }))
}

async fn read(Mine(memory): Mine, Body(ask): Body<Read>) -> Result<Json<Text>, Error> {
    let text = blocking(move || search::read(&memory.store.reader(), ask.id)).await?;
    Ok(Json(Text { text }))
}

async fn status(
    State(app): State<App>,
    Mine(memory): Mine,
    Body(ask): Body<StatusRequest>,
) -> Result<Json<Status>, Error> {
    embed_waiting(&app, &memory);
    let status = blocking(move || {
        let trouble = memory.round.borrow().trouble.clone();
        Ok(Status {
            link: exchange::status(&memory.store, trouble)?,
            ..memory.store.status(&ask)?
        })
    });
    Ok(Json(status.await?))
}

// --- The relay -------------------------------------------------------------

/// What goes wrong with the relay is for the person to read, and not for the log.
fn relay_trouble(why: anyhow::Error) -> Error {
    Error(StatusCode::BAD_GATEWAY, format!("{why:#}"))
}

async fn link(Mine(memory): Mine, Body(ask): Body<LinkRequest>) -> Result<Json<Linked>, Error> {
    let address = &ask.link.address;
    if !(address.starts_with("https://") || address.starts_with("http://")) {
        return Err(Error::new(StatusCode::BAD_REQUEST, "that is no address"));
    }
    let _turn = memory.relay.lock().await;
    let linked = {
        let memory = memory.clone();
        blocking(move || exchange::link(&memory.store, &ask.link, ask.invite)).await
    };
    let needs_invite = !linked.map_err(relay_trouble)?;
    memory.round.send_replace(Synced::default());
    Ok(Json(Linked { needs_invite }))
}

async fn unlink(Mine(memory): Mine) -> Result<Json<()>, Error> {
    let _turn = memory.relay.lock().await;
    memory.round.send_replace(Synced::default());
    let memory = memory.clone();
    Ok(Json(
        blocking(move || exchange::unlink(&memory.store)).await?,
    ))
}

async fn passes(Mine(memory): Mine, Body(ask): Body<PassRequest>) -> Result<Json<Text>, Error> {
    let _turn = memory.relay.lock().await;
    let text = {
        let memory = memory.clone();
        blocking(move || exchange::passes(&memory.store, &ask)).await
    };
    Ok(Json(Text {
        text: text.map_err(relay_trouble)?,
    }))
}

/// Sends and fetches what is new. A first round can take minutes, so the answer
/// comes earlier, and the round goes on.
async fn sync(State(app): State<App>, Mine(memory): Mine) -> Result<Json<Synced>, Error> {
    let mut round = memory.round.subscribe();
    let start = memory.round.send_if_modified(|r| {
        let start = !r.running;
        if start {
            *r = Synced {
                running: true,
                trouble: r.trouble.take(),
                ..Synced::default()
            };
        }
        start
    });
    if start {
        let memory = memory.clone();
        tokio::spawn(async move {
            let _turn = memory.relay.lock().await;
            let done = {
                let memory = memory.clone();
                blocking(move || exchange::run(&memory.store)).await
            };
            let synced = match done {
                Ok(None) => Synced::default(),
                Ok(Some(out)) => Synced {
                    linked: true,
                    sent: out.sent,
                    received: out.received,
                    trouble: (!out.trouble.is_empty()).then(|| out.trouble.join(". ")),
                    ..Synced::default()
                },
                Err(why) => Synced {
                    linked: true,
                    trouble: Some(format!("{why:#}")),
                    ..Synced::default()
                },
            };
            if synced.received > 0 {
                embed_waiting(&app, &memory);
            }
            memory.round.send_replace(synced);
        });
    }
    let done = tokio::time::timeout(ROUND, round.wait_for(|r| !r.running)).await;
    Ok(Json(match done {
        Ok(Ok(round)) => round.clone(),
        _ => Synced {
            linked: true,
            running: true,
            ..Synced::default()
        },
    }))
}

fn router(app: App) -> Router {
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/v1/sessions", post(upload))
        .route("/v1/recall", post(recall))
        .route("/v1/read", post(read))
        .route("/v1/status", post(status))
        .route("/v1/link", post(link))
        .route("/v1/unlink", post(unlink))
        .route("/v1/passes", post(passes))
        .route("/v1/sync", post(sync))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(app)
}

pub fn serve(data: &Path, listen: SocketAddr) -> Result<()> {
    let embedder = Embedder::from_settings(|name| std::env::var(name).ok())?;
    let app = Arc::new(Server {
        accounts: Accounts::open(data)?,
        embedder,
        embed_gate: Semaphore::new(EMBED_AT_ONCE),
        open: Mutex::default(),
    });
    let accounts = app.accounts.list()?.len();
    let ours = app.clone();
    http::serve(
        listen,
        move || {
            tokio::spawn(sweep(app.clone(), IDLE, SWEEP));
            router(app)
        },
        |at| {
            println!("Listening on http://{at}");
            println!("Data: {} ({})", data.display(), plural(accounts, "account"));
            match &ours.embedder {
                Some(e) => println!("Embeddings: {}, sent to {}", e.name(), e.place()),
                None => println!("Embeddings: none, so recall matches words only"),
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(data: &Path) -> App {
        Arc::new(Server {
            accounts: Accounts::open(data).unwrap(),
            embedder: None,
            embed_gate: Semaphore::new(1),
            open: Mutex::default(),
        })
    }

    #[tokio::test]
    async fn an_unused_store_is_closed_and_opens_again() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app(tmp.path());
        let code = app.accounts.add("ada").unwrap();
        let mut headers = HeaderMap::new();
        let bearer = format!("Bearer {}", code.token());
        headers.insert(axum::http::header::AUTHORIZATION, bearer.parse().unwrap());
        headers.insert(KEY_HEADER, code.key().parse().unwrap());
        let is_open = || {
            let slot = app.open.lock().unwrap().values().next().unwrap().clone();
            let open = slot.try_lock();
            open.is_ok_and(|s| s.is_some())
        };
        let every = Duration::from_millis(5);
        let sweeper = tokio::spawn(sweep(app.clone(), Duration::ZERO, every));

        let Ok(memory) = enter(&app, &headers).await else {
            panic!("the code does not open the account");
        };
        tokio::time::sleep(20 * every).await;
        assert!(is_open(), "somebody still uses it");
        let weak = Arc::downgrade(&memory);
        drop(memory);
        tokio::time::sleep(20 * every).await;
        assert!(!is_open());
        assert!(weak.upgrade().is_none(), "its key and index are gone");
        sweeper.abort();
        assert!(enter(&app, &headers).await.is_ok());
    }
}
