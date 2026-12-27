//! The MCP server that an agent starts: newline-delimited JSON-RPC over stdio.
use crate::client::{Client, Login};
use crate::project::{self, Project};
use crate::text::plural;
use crate::wire::{Recall, Scope, StatusRequest};
use crate::{paths, sync};
use anyhow::Result;
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

const NEWEST_PROTOCOL: &str = "2025-11-25";
const PROTOCOLS: [&str; 4] = ["2024-11-05", "2025-03-26", "2025-06-18", NEWEST_PROTOCOL];
/// How often new session lines are sent while the agent is open.
const REST: Duration = Duration::from_secs(30);
/// How long a recall may wait for the newest lines to be sent.
const PATIENCE: Duration = Duration::from_secs(3);
/// The command that `finish` starts.
pub const LAST_SYNC: &str = "last-sync";
const DEFAULT_LIMIT: u64 = 6;
const MAX_LIMIT: u64 = 20;

/// Goes into the agent's context at the start of every session, so it is short.
/// Some agents cut it after about 100 characters, and some start without it unless
/// it comes at once, so it does not wait for the server.
const INSTRUCTIONS: &str = "Search the user's earlier coding sessions with `recall` before you ask or \
    investigate. They come from every agent and device the user has. Call it before asking the \
    user something they may have told an agent before, when they refer to earlier work, and \
    before you repeat an investigation.";

pub fn serve() -> Result<()> {
    let login = Login::load()?;
    let cwd = std::env::var_os("CLAUDE_PROJECT_DIR")
        .map(PathBuf::from)
        .map_or_else(std::env::current_dir, Ok)?;
    let server = Server {
        client: Client::new(&login)?,
        project: project::resolve(&cwd).on(&login.device),
        session: std::env::var("CLAUDE_CODE_SESSION_ID").ok(),
        folder: paths::is_meh_worktree(&cwd).then(|| cwd.to_string_lossy().into_owned()),
        login,
        account: Mutex::default(),
    };
    let server = Arc::new(server);
    let sender = server.clone();
    std::thread::spawn(move || {
        loop {
            // The next round tries again, and a recall says what is wrong.
            let _ = sender.send_new(None, Instant::now() + REST);
            let _ = sender.client.exchange();
            std::thread::sleep(REST);
        }
    });
    #[cfg(unix)]
    std::thread::spawn(|| {
        if wait_for_signal().is_ok() {
            finish();
            std::process::exit(0);
        }
    });
    let answered = server.answer_all();
    finish();
    answered
}

/// The end of the session is still unsent. Agents give their servers no time to
/// close, and may write their last lines later, so another process sends it.
fn finish() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let Ok(me) = std::env::current_exe() else {
            return;
        };
        let mut command = Command::new(me);
        command
            .arg(LAST_SYNC)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // Out of the agent's group, which may be stopped as a whole.
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let _ = command.spawn();
    });
}

#[cfg(unix)]
fn wait_for_signal() -> Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()?;
    runtime.block_on(async {
        let mut term = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        tokio::select! {
            _ = term.recv() => {}
            _ = interrupt.recv() => {}
        }
        Ok(())
    })
}

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

struct Server {
    client: Client,
    login: Login,
    project: Project,
    session: Option<String>,
    /// Set when only one conversation runs in this folder, see `Recall::folder`.
    folder: Option<String>,
    /// The server's ID for the account, once it has told us.
    account: Mutex<Option<String>>,
}

impl Server {
    fn answer_all(&self) -> Result<()> {
        let mut out = std::io::stdout().lock();
        for line in std::io::stdin().lock().lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let reply = match serde_json::from_str::<Value>(&line) {
                Ok(request) => self.answer(&request),
                Err(_) => Some(error(&Value::Null, -32700, "Parse error")),
            };
            if let Some(reply) = reply {
                writeln!(out, "{reply}")?;
                out.flush()?;
            }
        }
        Ok(())
    }

    /// Sends new session lines. Returns what a recall should say about the rest.
    fn send_new(&self, wait: Option<Instant>, deadline: Instant) -> Result<Option<String>> {
        let known = self
            .account
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let account = match known {
            Some(account) => account,
            None => {
                let ask = StatusRequest {
                    project: self.project.key.clone(),
                    root: self.project.root.clone(),
                    session: None,
                };
                let account = self.client.status(&ask, PATIENCE)?.account;
                *self.account.lock().unwrap_or_else(|e| e.into_inner()) = Some(account.clone());
                account
            }
        };
        let sent = sync::run(
            &self.client,
            &self.login,
            &account,
            wait,
            Some(deadline),
            |_, _| {},
        )?;
        Ok(match sent {
            None => Some("Older sessions are still being sent, so there may be more soon.".into()),
            Some(o) if o.left > 0 => Some(format!(
                "{} still to be sent, so there may be more soon.",
                plural(o.left, "older session file")
            )),
            Some(_) => None,
        })
    }

    fn answer(&self, request: &Value) -> Option<Value> {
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
                    "instructions": INSTRUCTIONS,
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

    fn call(&self, params: &Value) -> Result<String> {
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
                let recall = Recall {
                    query: text.to_string(),
                    scope,
                    project: self.project.key.clone(),
                    root: self.project.root.clone(),
                    session,
                    folder: self.folder.clone(),
                    limit: args["limit"]
                        .as_u64()
                        .unwrap_or(DEFAULT_LIMIT)
                        .clamp(1, MAX_LIMIT) as usize,
                };
                // Memory that is slightly behind is better than no answer.
                let deadline = Instant::now() + PATIENCE;
                let note = self.send_new(Some(deadline), deadline).unwrap_or_default();
                let mut out = self.client.recall(&recall)?;
                if let Some(note) = note {
                    out.push('\n');
                    out.push_str(&note);
                }
                Ok(out)
            }
            Some("recall_read") => {
                let id = args["id"]
                    .as_i64()
                    .or_else(|| args["id"].as_str()?.trim_matches(['[', ']']).parse().ok());
                let id = id.ok_or_else(|| anyhow::anyhow!("give the number of a passage"))?;
                self.client.read(id)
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
            "description": "Search what was said and done in the user's earlier sessions with \
                Claude Code, Codex and Meh, on all their devices: decisions and their reasons, preferences, errors and their fixes, \
                commands, file paths. Returns short quotes with a number each. Use a few specific \
                words, as in \"postgres pool timeout\", or a short question.",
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
