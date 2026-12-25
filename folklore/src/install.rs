//! Adds Lore to the agents that are already here, and takes it out again.
//!
//! The agents' own commands do the work. One plugin folder serves both, since
//! Codex also reads the Claude Code plugin format.
use crate::harness::Harness;
use crate::paths;
use crate::store::private_dir;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const PLUGIN: &str = "folklore@folklore";
/// Lets Claude Code use recall without asking in every project.
const PERMISSION: &str = "mcp__plugin_folklore_lore";

pub struct Agent {
    pub harness: Harness,
    program: PathBuf,
}

pub fn agents() -> Vec<Agent> {
    Harness::ALL
        .into_iter()
        .filter_map(|harness| find_program(harness.id()).map(|program| Agent { harness, program }))
        .collect()
}

fn find_program(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let home = paths::home();
    std::env::split_paths(&path)
        // Where the installers put them, for a shell that has not been restarted.
        .chain([home.join(".local/bin"), home.join(".claude/local")])
        .map(|dir| dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)))
        .find(|p| p.is_file())
}

fn program_path() -> PathBuf {
    paths::data_dir()
        .join("bin")
        .join(format!("folklore{}", std::env::consts::EXE_SUFFIX))
}

fn plugin_dir() -> PathBuf {
    paths::data_dir().join("plugin")
}

pub fn install(agent: &Agent) -> Result<()> {
    let plugin = plugin_dir();
    let plugin = plugin
        .to_str()
        .context("the data folder's path is not UTF-8")?;
    match agent.harness {
        Harness::Claude => {
            agent.run(&["plugin", "marketplace", "add", plugin])?;
            agent.run(&["plugin", "install", PLUGIN])?;
            edit_permission(true)?;
        }
        Harness::Codex => {
            agent.run(&["plugin", "marketplace", "add", plugin])?;
            agent.run(&["plugin", "add", PLUGIN])?;
        }
    }
    Ok(())
}

pub fn uninstall(agent: &Agent) -> Result<()> {
    let remove = match agent.harness {
        Harness::Claude => "uninstall",
        Harness::Codex => "remove",
    };
    // Try each step even if one fails, and then say what went wrong.
    let steps = [
        agent.run(&["plugin", remove, PLUGIN]),
        agent.run(&["plugin", "marketplace", "remove", "folklore"]),
        match agent.harness {
            Harness::Claude => edit_permission(false),
            Harness::Codex => Ok(()),
        },
    ];
    steps.into_iter().collect()
}

impl Agent {
    fn run(&self, args: &[&str]) -> Result<()> {
        let out = Command::new(&self.program)
            .args(args)
            .stdin(std::process::Stdio::null())
            .output()
            .with_context(|| format!("starting {}", self.program.display()))?;
        if !out.status.success() {
            let said = [out.stderr, out.stdout].concat();
            bail!(
                "`{} {}` failed: {}",
                self.harness.id(),
                args.join(" "),
                String::from_utf8_lossy(&said).trim()
            );
        }
        Ok(())
    }
}

/// Copies this program to a place that stays, and writes the plugin around it.
pub fn write_files() -> Result<()> {
    private_dir(&paths::data_dir())?;
    let program = program_path();
    let me = std::env::current_exe()?;
    let same = |a: &Path, b: &Path| matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b);
    if !same(&me, &program) {
        fs::create_dir_all(program.parent().context("no parent")?)?;
        // A running copy cannot be written to, but it can be replaced.
        let new = program.with_extension("new");
        fs::copy(&me, &new).with_context(|| format!("writing {}", new.display()))?;
        fs::rename(&new, &program)?;
    }
    let root = plugin_dir();
    let plugin = root.join("plugins/folklore");
    let about = "Recall from your earlier Claude Code and Codex sessions, on this computer";
    let author = json!({"name": "BYK", "url": "https://github.com/BYK/loreai"});
    write_json(
        &root.join(".claude-plugin/marketplace.json"),
        &json!({
            "name": "folklore", "description": about, "owner": author,
            "plugins": [{"name": "folklore", "source": "./plugins/folklore", "description": about}],
        }),
    )?;
    write_json(
        &plugin.join(".claude-plugin/plugin.json"),
        &json!({
            "name": "folklore", "version": env!("CARGO_PKG_VERSION"),
            "description": about, "author": author,
            // Codex then lists recall up front and not behind its tool search. In
            // Claude Code, the tools themselves ask for that.
            "mcpServers": {"lore": {
                "command": program, "args": ["mcp"], "omit_tools_from": ["deferred"],
            }},
        }),
    )
}

fn write_json(path: &Path, value: &Value) -> Result<()> {
    fs::create_dir_all(path.parent().context("no parent")?)?;
    fs::write(path, serde_json::to_string_pretty(value)? + "\n")
        .with_context(|| format!("writing {}", path.display()))
}

fn edit_permission(add: bool) -> Result<()> {
    let path = paths::claude_dir().join("settings.json");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !add => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}".into(),
        Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
    };
    let mut settings: Value = serde_json::from_str(&text)
        .with_context(|| format!("{} is not valid JSON, so it was left alone", path.display()))?;
    if !change_permission(&mut settings, add) {
        return Ok(());
    }
    // Follow a link, as in a dotfiles repository, and never leave half a file.
    let path = path.canonicalize().unwrap_or(path);
    let new = path.with_extension("json.folklore");
    fs::write(&new, serde_json::to_string_pretty(&settings)? + "\n")?;
    if let Ok(meta) = fs::metadata(&path) {
        fs::set_permissions(&new, meta.permissions())?;
    }
    fs::rename(&new, &path)?;
    Ok(())
}

/// Returns whether anything changed. Leaves a file of an unexpected shape alone.
fn change_permission(settings: &mut Value, add: bool) -> bool {
    let Some(settings) = settings.as_object_mut() else {
        return false;
    };
    let is_ours = |rule: &Value| rule == PERMISSION;
    if add {
        let permissions = settings.entry("permissions").or_insert_with(|| json!({}));
        let Some(permissions) = permissions.as_object_mut() else {
            return false;
        };
        let allow = permissions.entry("allow").or_insert_with(|| json!([]));
        let Some(allow) = allow.as_array_mut() else {
            return false;
        };
        if allow.iter().any(is_ours) {
            return false;
        }
        allow.push(PERMISSION.into());
        return true;
    }
    let Some(permissions) = settings
        .get_mut("permissions")
        .and_then(Value::as_object_mut)
    else {
        return false;
    };
    let Some(allow) = permissions.get_mut("allow").and_then(Value::as_array_mut) else {
        return false;
    };
    let before = allow.len();
    allow.retain(|rule| !is_ours(rule));
    if allow.len() == before {
        return false;
    }
    if allow.is_empty() {
        permissions.shift_remove("allow");
    }
    if permissions.is_empty() {
        settings.shift_remove("permissions");
    }
    true
}

/// Everything in the data folder is ours, so only remove what we know by name.
/// The history can hold sessions that the agents deleted, so it is a choice.
pub fn remove_files(history: bool) -> Result<()> {
    let dir = paths::data_dir();
    if history {
        for name in ["index.db", "index.db-wal", "index.db-shm"] {
            remove(fs::remove_file(dir.join(name)))?;
        }
    }
    for name in ["bin", "plugin"] {
        remove(fs::remove_dir_all(dir.join(name)))?;
    }
    // Stays if something else is in it.
    let _ = fs::remove_dir(&dir);
    Ok(())
}

fn remove(done: std::io::Result<()>) -> Result<()> {
    match done {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_goes_in_and_comes_out_without_a_trace() {
        for before in [
            json!({}),
            json!({"model": "opus", "permissions": {"deny": ["Read(.env)"], "allow": ["Bash(ls)"]}, "z": 1}),
        ] {
            let mut settings = before.clone();
            assert!(change_permission(&mut settings, true));
            assert!(!change_permission(&mut settings, true));
            assert!(change_permission(&mut settings, false));
            assert_eq!(settings.to_string(), before.to_string());
            assert!(!change_permission(&mut settings, false));
        }
        for odd in [
            json!([]),
            json!({"permissions": []}),
            json!({"permissions": {"allow": "x"}}),
        ] {
            let mut settings = odd.clone();
            assert!(!change_permission(&mut settings, true));
            assert_eq!(settings, odd);
        }
    }
}
