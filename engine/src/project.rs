//! Works out which project a directory belongs to, without running git.
//!
//! Checkouts and worktrees of one repository share a key when they share an
//! `origin` remote, so history follows the repository and not the folder.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Project {
    /// `github.com/owner/repo` when there is an origin remote, else the root path.
    pub key: String,
    /// Main checkout of the repository, or the directory itself outside git.
    pub root: String,
}

impl Project {
    /// A path means something on one device only, so it carries the device's name.
    pub fn on(self, device: &str) -> Project {
        let root = format!("{device}:{}", self.root);
        let key = if self.key == self.root {
            root.clone()
        } else {
            self.key
        };
        Project { key, root }
    }
}

pub fn resolve(cwd: &Path) -> Project {
    let cwd = normalize(cwd);
    // Claude Code keeps worktrees inside the repository and deletes them later,
    // so fall back to the repository when the worktree is gone.
    let text = cwd.to_string_lossy().into_owned();
    let start = match text.find("/.claude/worktrees/") {
        Some(i) if !cwd.exists() => PathBuf::from(&text[..i]),
        _ => cwd,
    };
    for dir in start.ancestors() {
        let dot_git = dir.join(".git");
        let Ok(meta) = fs::metadata(&dot_git) else {
            continue;
        };
        let common = if meta.is_dir() {
            dot_git
        } else {
            match linked_git_dir(dir, &dot_git) {
                Some(d) => d,
                None => continue,
            }
        };
        let root = match (common.file_name(), common.parent()) {
            (Some(name), Some(parent)) if name == ".git" => parent.to_path_buf(),
            _ => dir.to_path_buf(),
        };
        let root = root.to_string_lossy().into_owned();
        let key = fs::read_to_string(common.join("config"))
            .ok()
            .and_then(|c| origin_url(&c))
            .and_then(|u| normalize_remote(&u))
            .unwrap_or_else(|| root.clone());
        return Project { key, root };
    }
    let root = start.to_string_lossy().into_owned();
    Project {
        key: root.clone(),
        root,
    }
}

/// Follows a worktree's `.git` file to the main repository's git directory.
fn linked_git_dir(dir: &Path, dot_git: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(dot_git).ok()?;
    let git_dir = normalize(&dir.join(text.trim().strip_prefix("gitdir:")?.trim()));
    match fs::read_to_string(git_dir.join("commondir")) {
        Ok(common) => Some(normalize(&git_dir.join(common.trim()))),
        Err(_) => Some(git_dir),
    }
}

fn origin_url(config: &str) -> Option<String> {
    let mut in_origin = false;
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            in_origin = line.replace(' ', "") == "[remote\"origin\"]";
        } else if in_origin
            && let Some((k, v)) = line.split_once('=')
            && k.trim() == "url"
        {
            return Some(v.trim().to_string());
        }
    }
    None
}

/// `git@github.com:A/b.git`, `https://user:token@github.com/a/b` and
/// `ssh://git@github.com/a/b` all become `github.com/a/b`.
pub fn normalize_remote(url: &str) -> Option<String> {
    let url = url.trim();
    let rest = match url.split_once("://") {
        Some(("file", _)) => return None,
        Some((_, rest)) => rest.to_string(),
        None => {
            // scp style: host:path. Anything else is a local path.
            let (host, path) = url.split_once(':')?;
            if host.contains('/') || host.len() < 2 {
                return None;
            }
            format!("{host}/{path}")
        }
    };
    let (host, path) = rest.split_once('/')?;
    let host = host.rsplit('@').next().unwrap_or(host);
    let path = path.trim_matches('/').trim_end_matches(".git");
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some(format!("{host}/{path}").to_lowercase())
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remotes_with_different_spellings_match() {
        let want = Some("github.com/byk/loreai".to_string());
        for url in [
            "git@github.com:BYK/loreai.git",
            "https://github.com/BYK/loreai",
            "https://user:token@github.com/byk/loreai.git",
            "ssh://git@github.com/BYK/loreai.git/",
        ] {
            assert_eq!(normalize_remote(url), want, "{url}");
        }
        for local in ["/srv/repo.git", "../repo", "file:///srv/repo", "C:\\repo"] {
            assert_eq!(normalize_remote(local), None, "{local}");
        }
    }

    #[test]
    fn worktrees_belong_to_the_main_checkout() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("main");
        let tree = tmp.path().join("tree");
        fs::create_dir_all(main.join(".git/worktrees/tree")).unwrap();
        fs::create_dir_all(tree.join("src")).unwrap();
        fs::write(main.join(".git/worktrees/tree/commondir"), "../..\n").unwrap();
        fs::write(
            tree.join(".git"),
            format!("gitdir: {}/.git/worktrees/tree\n", main.display()),
        )
        .unwrap();
        let expected = resolve(&main);
        assert_eq!(expected.key, main.to_string_lossy());
        assert_eq!(resolve(&tree.join("src")), expected);
        // Removed Claude Code worktrees still map to their repository.
        assert_eq!(resolve(&main.join(".claude/worktrees/gone")), expected);

        fs::write(
            main.join(".git/config"),
            "[remote \"origin\"]\n\turl = git@github.com:acme/widgets.git\n",
        )
        .unwrap();
        assert_eq!(resolve(&tree).key, "github.com/acme/widgets");
    }
}
