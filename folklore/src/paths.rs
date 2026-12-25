//! Where things live on disk.
use std::env;
use std::path::PathBuf;

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub fn home() -> PathBuf {
    env_path("HOME")
        .or_else(|| env_path("USERPROFILE"))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Everything Folklore owns: the index, the installed binary and the plugin.
pub fn data_dir() -> PathBuf {
    env_path("FOLKLORE_HOME").unwrap_or_else(|| {
        env_path("XDG_DATA_HOME")
            .unwrap_or_else(|| home().join(".local/share"))
            .join("folklore")
    })
}

pub fn claude_dir() -> PathBuf {
    env_path("CLAUDE_CONFIG_DIR").unwrap_or_else(|| home().join(".claude"))
}

pub fn codex_dir() -> PathBuf {
    env_path("CODEX_HOME").unwrap_or_else(|| home().join(".codex"))
}

/// Meh gives every agent a folder of its own, laid out like the agent's usual one.
pub fn meh_accounts() -> PathBuf {
    env_path("MEH_HOME")
        .unwrap_or_else(|| home().join(".meh"))
        .join("accounts")
}
