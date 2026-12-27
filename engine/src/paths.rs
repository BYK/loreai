//! Where things live on disk.
use anyhow::{Context, Result};
use std::env;
use std::fs;
use std::io::Write;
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

/// Everything this program keeps on a client: the sign-in, how far each session
/// file was sent, the installed program and the plugin.
pub fn data_dir() -> PathBuf {
    env_path("LORE_ENGINE_HOME").unwrap_or_else(|| {
        env_path("XDG_DATA_HOME")
            .unwrap_or_else(|| home().join(".local/share"))
            .join("lore-engine")
    })
}

/// Creates a folder that nobody else on the machine may read.
pub fn private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Replaces a file in one step, readable by its owner only.
pub fn write_private(path: &Path, text: &str) -> Result<()> {
    let new = path.with_extension("new");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write = || -> std::io::Result<()> {
        options.open(&new)?.write_all(text.as_bytes())?;
        fs::rename(&new, path)
    };
    write().with_context(|| format!("writing {}", path.display()))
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
