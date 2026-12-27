//! Reads the session files that coding agents already keep on disk.
//!
//! Both formats are private to their makers and change without notice, so every
//! field is optional and unknown lines are skipped.
use crate::paths;
use crate::project::normalize_remote;
use crate::text::{clip, strip_blocks};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Harness {
    Claude,
    Codex,
}

impl Harness {
    pub const ALL: [Harness; 2] = [Harness::Claude, Harness::Codex];

    pub fn id(self) -> &'static str {
        match self {
            Harness::Claude => "claude",
            Harness::Codex => "codex",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Harness::Claude => "Claude Code",
            Harness::Codex => "Codex",
        }
    }

    pub fn from_id(id: &str) -> Option<Harness> {
        Harness::ALL.into_iter().find(|h| h.id() == id)
    }

    pub fn name_of(id: &str) -> &'static str {
        Harness::from_id(id).map_or("Unknown", Harness::name)
    }
}

/// What a passage is. The order of trust is set in `search.rs`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    User,
    Assistant,
    Summary,
    Tool,
    Output,
}

impl Kind {
    pub fn id(self) -> &'static str {
        match self {
            Kind::User => "user",
            Kind::Assistant => "assistant",
            Kind::Summary => "summary",
            Kind::Tool => "tool",
            Kind::Output => "output",
        }
    }

    pub fn from_id(id: &str) -> Kind {
        match id {
            "user" => Kind::User,
            "assistant" => Kind::Assistant,
            "summary" => Kind::Summary,
            "tool" => Kind::Tool,
            _ => Kind::Output,
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Event {
    /// Facts about the session. Later values win, except the directory.
    Meta {
        id: Option<String>,
        cwd: Option<String>,
        remote: Option<String>,
        title: Option<String>,
    },
    Message {
        kind: Kind,
        text: String,
        at: i64,
    },
    /// The file holds something that is not a conversation with the user.
    Ignore,
}

pub struct SessionFile {
    pub harness: Harness,
    pub path: PathBuf,
    pub size: u64,
    pub mtime_ms: i64,
}

/// Printed at the top of every recall result. Lets us recognise our own output
/// inside later sessions, so recalled text is not indexed a second time.
pub const RECALL_MARKER: &str = "Lore recall:";

const TOOL_CHARS: usize = 600;
const OUTPUT_CHARS: usize = 1500;

/// All session files, newest first: from direct use of each agent, and from Meh.
pub fn session_files() -> Vec<SessionFile> {
    let mut folders = vec![paths::claude_dir(), paths::codex_dir()];
    folders.extend(read_dir(&paths::meh_accounts()));
    let mut out = Vec::new();
    for folder in folders {
        // Claude Code: projects/<mangled path>/<session>.jsonl. Subagent transcripts
        // sit one level deeper and are left out: their result is in the parent.
        for project in read_dir(&folder.join("projects")) {
            for file in read_dir(&project) {
                push_file(&mut out, Harness::Claude, file);
            }
        }
        // Codex: sessions/<year>/<month>/<day>/rollout-<time>-<session>.jsonl
        let mut pending = vec![folder.join("sessions"), folder.join("archived_sessions")];
        while let Some(dir) = pending.pop() {
            for path in read_dir(&dir) {
                if path.is_dir() {
                    pending.push(path);
                } else {
                    push_file(&mut out, Harness::Codex, path);
                }
            }
        }
    }
    out.sort_by_key(|f| std::cmp::Reverse(f.mtime_ms));
    out
}

fn read_dir(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .map(|entries| entries.flatten().map(|e| e.path()).collect())
        .unwrap_or_default()
}

fn push_file(out: &mut Vec<SessionFile>, harness: Harness, path: PathBuf) {
    let name = path.to_string_lossy();
    if !(name.ends_with(".jsonl") || name.ends_with(".jsonl.zst")) {
        return;
    }
    let Ok(meta) = fs::metadata(&path) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64);
    out.push(SessionFile {
        harness,
        size: meta.len(),
        mtime_ms,
        path,
    });
}

pub fn parse_line(harness: Harness, line: &Value) -> Vec<Event> {
    match harness {
        Harness::Claude => claude_line(line),
        Harness::Codex => codex_line(line),
    }
}

fn text_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn owned(value: &Value, key: &str) -> Option<String> {
    text_of(value, key).map(str::to_string)
}

fn message(kind: Kind, text: &str, at: i64) -> Option<Event> {
    let text = text.trim();
    let own_output = kind == Kind::Output
        && text
            .char_indices()
            .take(400)
            .any(|(i, _)| text[i..].starts_with(RECALL_MARKER));
    if text.is_empty() || own_output {
        return None;
    }
    Some(Event::Message {
        kind,
        text: text.to_string(),
        at,
    })
}

// --- Claude Code -----------------------------------------------------------

fn claude_line(line: &Value) -> Vec<Event> {
    let kind = text_of(line, "type").unwrap_or_default();
    let mut out = Vec::new();
    match kind {
        "custom-title" | "ai-title" | "summary" => {
            let title = owned(line, "customTitle")
                .or_else(|| owned(line, "aiTitle"))
                .or_else(|| owned(line, "summary"));
            out.push(Event::Meta {
                id: None,
                cwd: None,
                remote: None,
                title,
            });
            return out;
        }
        "user" | "assistant" => {}
        _ => return out,
    }
    if line["isSidechain"] == true || line["isMeta"] == true {
        return out;
    }
    out.push(Event::Meta {
        id: owned(line, "sessionId"),
        cwd: owned(line, "cwd"),
        remote: None,
        title: None,
    });
    let at = text_of(line, "timestamp").map_or(0, crate::text::parse_time);
    let speaker = match kind {
        _ if line["isCompactSummary"] == true => Kind::Summary,
        "user" => Kind::User,
        _ => Kind::Assistant,
    };
    let content = &line["message"]["content"];
    if let Some(text) = content.as_str() {
        out.extend(message(speaker, &claude_text(text), at));
    }
    for block in content.as_array().into_iter().flatten() {
        out.extend(match text_of(block, "type") {
            Some("text") => {
                let text = text_of(block, "text").unwrap_or_default();
                message(speaker, &claude_text(text), at)
            }
            Some("tool_use") => tool_call(text_of(block, "name"), &block["input"], at),
            Some("tool_result") => message(Kind::Output, &tool_output(&block["content"]), at),
            _ => None,
        });
    }
    out
}

/// Removes what Claude Code adds around the user's words.
fn claude_text(text: &str) -> String {
    let mut text = text.to_string();
    for tag in [
        "system-reminder",
        "local-command-caveat",
        "local-command-stdout",
        "command-name",
        "command-message",
    ] {
        text = strip_blocks(&text, tag);
    }
    if text.starts_with("[Request interrupted by user") {
        text.clear();
    }
    text
}

// --- Codex -----------------------------------------------------------------

fn codex_line(line: &Value) -> Vec<Event> {
    let payload = &line["payload"];
    let at = text_of(line, "timestamp").map_or(0, crate::text::parse_time);
    let event = match text_of(line, "type") {
        Some("session_meta") => {
            if payload["source"].get("subagent").is_some() || payload["thread_source"] == "subagent"
            {
                Some(Event::Ignore)
            } else {
                Some(Event::Meta {
                    id: owned(payload, "id"),
                    cwd: owned(payload, "cwd"),
                    remote: text_of(&payload["git"], "repository_url").and_then(normalize_remote),
                    title: None,
                })
            }
        }
        Some("compacted") => message(Kind::Summary, text_of(payload, "message").unwrap_or(""), at),
        Some("response_item") => codex_item(payload, at),
        _ => None,
    };
    event.into_iter().collect()
}

fn codex_item(item: &Value, at: i64) -> Option<Event> {
    match text_of(item, "type")? {
        "message" => {
            let kind = match text_of(item, "role")? {
                "user" => Kind::User,
                "assistant" => Kind::Assistant,
                _ => return None,
            };
            let parts: Vec<&str> = item["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| text_of(p, "text"))
                .filter(|t| kind != Kind::User || !codex_context(t))
                .collect();
            message(kind, &parts.join("\n"), at)
        }
        "function_call" => {
            let raw = text_of(item, "arguments").unwrap_or_default();
            let input = serde_json::from_str(raw).unwrap_or(Value::Null);
            let space = text_of(item, "namespace").unwrap_or_default();
            let name = format!("{space}{}", text_of(item, "name")?);
            tool_call(Some(&name), &input, at)
        }
        "custom_tool_call" => tool_call(text_of(item, "name"), &item["input"], at),
        "local_shell_call" => tool_call(Some("shell"), &item["action"], at),
        "function_call_output" | "custom_tool_call_output" => {
            message(Kind::Output, &tool_output(&item["output"]), at)
        }
        _ => None,
    }
}

/// Codex sends instructions and environment details as user messages.
fn codex_context(text: &str) -> bool {
    let text = text.trim_start();
    text.starts_with("# AGENTS.md instructions")
        || [
            "environment_context",
            "user_instructions",
            "turn_aborted",
            "skill",
            "subagent_notification",
            "INSTRUCTIONS",
        ]
        .iter()
        .any(|tag| {
            text.strip_prefix('<')
                .and_then(|t| t.strip_prefix(tag))
                .is_some_and(|t| t.starts_with('>'))
        })
}

// --- Tools -----------------------------------------------------------------

fn tool_call(name: Option<&str>, input: &Value, at: i64) -> Option<Event> {
    let name = name.unwrap_or("tool");
    // Our own searches would otherwise match every later search for the same words.
    if name.contains("lore") && name.contains("recall") {
        return None;
    }
    let mut parts = Vec::new();
    if let Some(text) = input.as_str() {
        parts.push(text.to_string());
    }
    for key in [
        "description",
        "command",
        "cmd",
        "file_path",
        "path",
        "pattern",
        "query",
        "url",
        "prompt",
        "old_string",
        "new_string",
        "content",
    ] {
        match &input[key] {
            Value::String(s) => parts.push(s.clone()),
            Value::Array(items) => {
                let words: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
                parts.push(words.join(" "));
            }
            _ => {}
        }
    }
    if parts.is_empty() && !input.is_null() {
        parts.push(input.to_string());
    }
    let body = clip(&parts.join("\n"), TOOL_CHARS);
    message(Kind::Tool, &format!("{name}: {body}"), at)
}

fn tool_output(content: &Value) -> String {
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .filter_map(|b| text_of(b, "text"))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(_) => owned(content, "content").unwrap_or_default(),
        _ => String::new(),
    };
    clip(&strip_blocks(&text, "system-reminder"), OUTPUT_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn messages(harness: Harness, line: Value) -> Vec<(Kind, String)> {
        parse_line(harness, &line)
            .into_iter()
            .filter_map(|e| match e {
                Event::Message { kind, text, .. } => Some((kind, text)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn claude_keeps_words_and_drops_wrapping() {
        let line = json!({"type":"user","sessionId":"s","cwd":"/p",
            "message":{"role":"user","content":"<system-reminder>noise</system-reminder>Use Postgres"}});
        assert_eq!(
            messages(Harness::Claude, line),
            [(Kind::User, "Use Postgres".into())]
        );
        let thinking = json!({"type":"assistant","message":{"content":[
            {"type":"thinking","thinking":"secret"},{"type":"text","text":"Done"}]}});
        assert_eq!(
            messages(Harness::Claude, thinking),
            [(Kind::Assistant, "Done".into())]
        );
        let meta = json!({"type":"user","isMeta":true,"message":{"content":"caveat"}});
        assert!(messages(Harness::Claude, meta).is_empty());
    }

    #[test]
    fn our_own_recalls_are_not_indexed() {
        let call = json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","name":"mcp__plugin_lore-engine_lore__recall","input":{"query":"auth"}}]}});
        assert!(messages(Harness::Claude, call).is_empty());
        let result = json!({"type":"user","message":{"content":[
            {"type":"tool_result","content":"Lore recall: 2 passages"}]}});
        assert!(messages(Harness::Claude, result).is_empty());
        let codex = json!({"type":"response_item","payload":{"type":"function_call_output",
            "output":"Wall time: 0.1 seconds\nOutput:\nLore recall: 2 passages"}});
        assert!(messages(Harness::Codex, codex).is_empty());
        let call = json!({"type":"response_item","payload":{"type":"function_call",
            "name":"recall","namespace":"mcp__lore","arguments":"{\"query\":\"auth\"}"}});
        assert!(messages(Harness::Codex, call).is_empty());
    }

    #[test]
    fn codex_context_is_not_the_user_talking() {
        let line = |text: &str| {
            json!({"type":"response_item","payload":{"type":"message",
            "role":"user","content":[{"type":"input_text","text":text}]}})
        };
        for text in [
            "<environment_context>\n<cwd>/p</cwd></environment_context>",
            "# AGENTS.md instructions for /p\n",
        ] {
            assert!(messages(Harness::Codex, line(text)).is_empty(), "{text}");
        }
        assert_eq!(messages(Harness::Codex, line("Fix <b>this</b>")).len(), 1);
    }

    #[test]
    fn codex_subagent_sessions_are_ignored() {
        let line = json!({"type":"session_meta","payload":{"id":"x","cwd":"/p",
            "source":{"subagent":{"thread_spawn":{}}}}});
        assert_eq!(parse_line(Harness::Codex, &line), [Event::Ignore]);
    }
}
