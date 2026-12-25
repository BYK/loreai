//! The MCP server that an agent starts: newline-delimited JSON-RPC over stdio.
use crate::project::{self, Project};
use crate::search::{self, Query, Scope, plural};
use crate::text::{date, one_line};
use crate::{harness, index, paths, store};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

const NEWEST_PROTOCOL: &str = "2025-11-25";
const PROTOCOLS: [&str; 4] = ["2024-11-05", "2025-03-26", "2025-06-18", NEWEST_PROTOCOL];
/// How long a recall may wait for new session lines to be indexed.
const PATIENCE: Duration = Duration::from_secs(3);
const DEFAULT_LIMIT: u64 = 6;
const MAX_LIMIT: u64 = 20;

pub fn serve() -> Result<()> {
    // The first index can take a while, and the agent must not wait for it.
    std::thread::spawn(|| {
        let mut db = store::open()?;
        index::refresh(&mut db, &harness::session_files(), None, |_, _| {})
    });
    let cwd = std::env::var_os("CLAUDE_PROJECT_DIR")
        .map(PathBuf::from)
        .map_or_else(std::env::current_dir, Ok)?;
    let mut server = Server {
        db: store::open()?,
        project: project::resolve(&cwd),
        session: std::env::var("CLAUDE_CODE_SESSION_ID").ok(),
        folder: paths::is_meh_worktree(&cwd).then(|| cwd.to_string_lossy().into_owned()),
    };
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(request) => server.answer(&request),
            Err(_) => Some(error(&Value::Null, -32700, "Parse error")),
        };
        if let Some(reply) = reply {
            writeln!(out, "{reply}")?;
            out.flush()?;
        }
    }
    Ok(())
}

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

struct Server {
    db: Connection,
    project: Project,
    session: Option<String>,
    /// Set when only one conversation runs in this folder, see `Query::folder`.
    folder: Option<String>,
}

impl Server {
    fn answer(&mut self, request: &Value) -> Option<Value> {
        // Notifications have no ID and get no answer.
        let id = request.get("id")?;
        let method = request["method"].as_str()?;
        let params = &request["params"];
        let result = match method {
            "initialize" => {
                let asked = params["protocolVersion"].as_str().unwrap_or_default();
                let version = PROTOCOLS
                    .iter()
                    .find(|v| **v == asked)
                    .unwrap_or(&NEWEST_PROTOCOL);
                json!({
                    "protocolVersion": version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "lore", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": self.instructions(),
                })
            }
            "ping" => json!({}),
            "tools/list" => json!({"tools": tools()}),
            "tools/call" => match self.call(params) {
                Ok(text) => json!({"content": [{"type": "text", "text": text}]}),
                Err(why) => json!({
                    "content": [{"type": "text", "text": format!("Recall failed: {why:#}")}],
                    "isError": true,
                }),
            },
            _ => return Some(error(id, -32601, "Method not found")),
        };
        Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
    }

    /// Goes into the agent's context at the start of every session, so it is short.
    fn instructions(&self) -> String {
        let mut text = String::from(
            "Lore remembers the user's earlier sessions with Claude Code and Codex on this \
             computer. Call `recall` before asking the user something they may have told an agent \
             before, when they refer to earlier work, and before you repeat an investigation.",
        );
        let stats = store::project_stats(&self.db, &self.project.key, self.session.as_deref());
        if let Ok(stats) = stats
            && stats.sessions > 0
        {
            text.push_str(&format!(
                " This project has {}. Latest:",
                plural(stats.sessions as usize, "earlier session")
            ));
            for (at, title) in stats.latest {
                text.push_str(&format!("\n- {}: {}", date(at), one_line(&title, 80)));
            }
        }
        text
    }

    fn call(&mut self, params: &Value) -> Result<String> {
        let args = &params["arguments"];
        // Codex says with each call which thread it comes from.
        let session = params["_meta"]["threadId"]
            .as_str()
            .map(str::to_string)
            .or_else(|| self.session.clone());
        match params["name"].as_str() {
            Some("recall") => {
                let text = args["query"].as_str().unwrap_or_default().trim();
                anyhow::ensure!(!text.is_empty(), "say what to look for in `query`");
                let scope = match args["scope"].as_str() {
                    None | Some("project") => Scope::Project,
                    Some("session") => Scope::Session,
                    Some("all") => Scope::All,
                    Some(other) => anyhow::bail!("unknown scope \"{other}\""),
                };
                anyhow::ensure!(
                    scope != Scope::Session || session.is_some(),
                    "this agent does not say which session it is in, so use another scope"
                );
                let query = Query {
                    text,
                    scope,
                    limit: args["limit"]
                        .as_u64()
                        .unwrap_or(DEFAULT_LIMIT)
                        .clamp(1, MAX_LIMIT) as usize,
                    session: session.as_deref(),
                    folder: self.folder.as_deref(),
                };
                let deadline = Instant::now() + PATIENCE;
                let files = harness::session_files();
                // An index that is slightly behind is better than no answer.
                let left = index::refresh(&mut self.db, &files, Some(deadline), |_, _| {})
                    .map_or(files.len(), |o| o.left);
                let hits = search::search(&self.db, &self.project, &query)?;
                let mut out = search::render(&self.db, &self.project, &query, &hits)?;
                if left > 0 {
                    out.push_str(&format!(
                        "\n{} still being indexed, so there may be more soon.",
                        plural(left, "older session file")
                    ));
                }
                Ok(out)
            }
            Some("recall_read") => {
                let id = args["id"]
                    .as_i64()
                    .or_else(|| args["id"].as_str()?.trim_matches(['[', ']']).parse().ok());
                let id = id.ok_or_else(|| anyhow::anyhow!("give the number of a passage"))?;
                search::read(&self.db, id)
            }
            _ => anyhow::bail!("there is no such tool"),
        }
    }
}

fn tools() -> Value {
    let hints = json!({
        "readOnlyHint": true, "destructiveHint": false,
        "idempotentHint": true, "openWorldHint": false,
    });
    json!([
        {
            "name": "recall",
            "title": "Search earlier sessions",
            "description": "Search what was said and done in the user's earlier Claude Code and \
                Codex sessions: decisions and their reasons, preferences, errors and their fixes, \
                commands, file paths. Returns short quotes with a number each. Use a few specific \
                words, as in \"postgres pool timeout\".",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Words to look for. Names, errors and file names work best."},
                    "scope": {
                        "type": "string", "enum": ["project", "session", "all"],
                        "description": "project (default): earlier sessions of this repository. session: this session, for what was lost when its context was compacted. all: every project."
                    },
                    "limit": {"type": "integer", "minimum": 1, "maximum": MAX_LIMIT}
                },
                "required": ["query"]
            },
            "annotations": hints,
            // Claude Code then lists it up front and not behind its tool search.
            "_meta": {"anthropic/alwaysLoad": true}
        },
        {
            "name": "recall_read",
            "title": "Read around a passage",
            "description": "Read the conversation around a passage that `recall` returned.",
            "inputSchema": {
                "type": "object",
                "properties": {"id": {"type": "integer", "description": "The number in brackets."}},
                "required": ["id"]
            },
            "annotations": hints,
            "_meta": {"anthropic/alwaysLoad": true}
        }
    ])
}
