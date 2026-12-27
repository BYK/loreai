//! The memory server: accounts, their encrypted stores, and recall over HTTP.
//!
//! A store is open only while its account is in use. The key arrives with each
//! request, so after a restart nothing can be read until a client comes back.
pub mod accounts;
mod embed;
mod search;
mod store;
mod vectors;

use crate::code::sha256_hex;
use crate::text::plural;
use crate::wire::{
    Failure, KEY_HEADER, Read, Recall, Scope, Status, StatusRequest, Text, Upload, Uploaded,
};
use accounts::Accounts;
use anyhow::{Context, Result};
use axum::extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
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
use tokio::sync::Semaphore;

const MAX_BODY: usize = 32 * 1024 * 1024;
const MAX_LIMIT: usize = 20;
/// Longer questions are cut. Nobody types this much.
const MAX_QUERY_CHARS: usize = 4_000;
/// A store that nobody used for this long is closed, and its key forgotten.
const IDLE: Duration = Duration::from_secs(5 * 60);
const SWEEP: Duration = Duration::from_secs(30);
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
}

type App = Arc<Server>;

// --- Errors ----------------------------------------------------------------

struct Error(StatusCode, String);

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(Failure { error: self.1 })).into_response()
    }
}

impl From<anyhow::Error> for Error {
    fn from(why: anyhow::Error) -> Error {
        if why.is::<WrongKey>() {
            return Error(StatusCode::FORBIDDEN, why.to_string());
        }
        // SQLite's messages name tables and columns, never their contents.
        eprintln!("request failed: {why:#}");
        Error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the server could not do that. Its log says why".into(),
        )
    }
}

/// A body that does not parse is answered like every other failure.
struct Body<T>(T);

impl<T: serde::de::DeserializeOwned> FromRequest<App> for Body<T> {
    type Rejection = Error;

    async fn from_request(request: Request, app: &App) -> Result<Body<T>, Error> {
        match Json::from_request(request, app).await {
            Ok(Json(body)) => Ok(Body(body)),
            Err(why) => Err(Error(why.status(), "the request makes no sense".into())),
        }
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work).await?
}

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
    let text = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let token = text(header::AUTHORIZATION.as_str()).and_then(|v| v.strip_prefix("Bearer "));
    let unknown = || {
        Error(
            StatusCode::UNAUTHORIZED,
            "this server does not know you".into(),
        )
    };
    let hash = sha256_hex(token.ok_or_else(unknown)?.as_bytes());
    let key = text(KEY_HEADER).ok_or_else(unknown)?.to_string();
    let id = {
        let app = app.clone();
        blocking(move || app.accounts.find(&hash)).await?
    };
    let id = id.ok_or_else(unknown)?;
    let slot = {
        let mut open = app.open.lock().unwrap_or_else(|e| e.into_inner());
        open.entry(id.clone()).or_default().clone()
    };
    let mut slot = slot.lock().await;
    if let Some(open) = slot.as_mut() {
        if !open.memory.store.opens_with(&key) {
            return Err(anyhow::Error::new(WrongKey).into());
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
        .await?
    };
    let memory = Arc::new(Memory {
        store,
        embedding: AtomicBool::new(false),
    });
    *slot = Some(Open {
        memory: memory.clone(),
        used: Instant::now(),
    });
    Ok(memory)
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
    Ok(Json(blocking(move || memory.store.status(&ask)).await?))
}

fn router(app: App) -> Router {
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/v1/sessions", post(upload))
        .route("/v1/recall", post(recall))
        .route("/v1/read", post(read))
        .route("/v1/status", post(status))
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
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind(listen)
            .await
            .with_context(|| format!("listening on {listen}"))?;
        println!("Listening on http://{}", listener.local_addr()?);
        println!("Data: {} ({})", data.display(), plural(accounts, "account"));
        match &app.embedder {
            Some(e) => println!("Embeddings: {}, sent to {}", e.name(), e.place()),
            None => println!("Embeddings: none, so recall matches words only"),
        }
        tokio::spawn(sweep(app.clone(), IDLE, SWEEP));
        axum::serve(listener, router(app))
            .with_graceful_shutdown(asked_to_stop())
            .await?;
        Ok(())
    })
}

async fn asked_to_stop() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = term.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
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
        headers.insert(header::AUTHORIZATION, bearer.parse().unwrap());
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
