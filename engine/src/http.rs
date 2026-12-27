//! What the engine and the relay have in common as web servers.
use crate::wire::Failure;
use anyhow::{Context, Result};
use axum::extract::{FromRequest, Request};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use std::net::SocketAddr;

/// An answer that says why not. Fine to show to whoever asked.
#[derive(Debug)]
pub struct Error(pub StatusCode, pub String);

impl Error {
    pub fn new(status: StatusCode, why: &str) -> Error {
        Error(status, why.into())
    }

    pub fn unknown() -> Error {
        Error::new(StatusCode::UNAUTHORIZED, "this server does not know you")
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.1)
    }
}

impl std::error::Error for Error {}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(Failure { error: self.1 })).into_response()
    }
}

impl From<anyhow::Error> for Error {
    fn from(why: anyhow::Error) -> Error {
        match why.downcast::<Error>() {
            Ok(error) => error,
            Err(why) => {
                // SQLite's messages name tables and columns, never their contents.
                eprintln!("request failed: {why:#}");
                Error::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "the server could not do that. Its log says why",
                )
            }
        }
    }
}

/// A body that does not parse is answered like every other failure.
pub struct Body<T>(pub T);

impl<S: Send + Sync, T: serde::de::DeserializeOwned> FromRequest<S> for Body<T> {
    type Rejection = Error;

    async fn from_request(request: Request, state: &S) -> Result<Body<T>, Error> {
        match Json::from_request(request, state).await {
            Ok(Json(body)) => Ok(Body(body)),
            Err(why) => Err(Error::new(why.status(), "the request makes no sense")),
        }
    }
}

pub fn text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

pub fn token(headers: &HeaderMap) -> Result<&str, Error> {
    text(headers, header::AUTHORIZATION.as_str())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(Error::unknown)
}

pub async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work).await?
}

/// Runs until the process is asked to stop. `ready` comes once it listens.
pub fn serve(
    listen: SocketAddr,
    router: impl FnOnce() -> Router,
    ready: impl FnOnce(SocketAddr),
) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind(listen)
            .await
            .with_context(|| format!("listening on {listen}"))?;
        ready(listener.local_addr()?);
        axum::serve(listener, router())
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
