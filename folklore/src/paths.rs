//! Where things live on disk.
use std::env;
use std::path::{Path, PathBuf};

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

fn meh_dir() -> PathBuf {
    env_path("MEH_HOME").unwrap_or_else(|| home().join(".meh"))
}

/// Meh gives every agent a folder of its own, laid out like the agent's usual one.
pub fn meh_accounts() -> PathBuf {
    meh_dir().join("accounts")
}

/// Meh starts most threads in a new worktree. Its connectors are not told which
/// session they serve, but they do start in that worktree.
pub fn is_meh_worktree(dir: &Path) -> bool {
    dir.starts_with(meh_dir().join("worktrees"))
}
