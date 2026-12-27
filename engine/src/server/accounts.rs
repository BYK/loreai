//! Who may use this server. Holds no memory and no key that opens any.
use crate::code::{Code, random_hex};
use crate::paths::private_dir;
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub struct Accounts {
    db: Mutex<Connection>,
    dir: PathBuf,
}

impl Accounts {
    pub fn open(data: &Path) -> Result<Accounts> {
        private_dir(data)?;
        let path = data.join("accounts.db");
        let db = Connection::open(&path).with_context(|| format!("opening {}", path.display()))?;
        db.busy_timeout(Duration::from_secs(10))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS accounts (
               id      TEXT PRIMARY KEY,
               name    TEXT NOT NULL UNIQUE,
               token   TEXT NOT NULL UNIQUE,  -- a hash of it
               created INTEGER NOT NULL
             );",
        )?;
        Ok(Accounts {
            db: Mutex::new(db),
            dir: data.join("stores"),
        })
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Makes an account and returns its code, which is not kept.
    pub fn add(&self, name: &str) -> Result<Code> {
        let code = Code::new()?;
        self.add_with(name, &code)?;
        Ok(code)
    }

    /// Makes an account for a code that is in use elsewhere.
    pub fn add_with(&self, name: &str, code: &Code) -> Result<()> {
        if name.is_empty() || name.chars().any(char::is_control) {
            bail!("give the account a name");
        }
        if self.find(&code.token_hash())?.is_some() {
            bail!("this code has an account here already");
        }
        let added = self.db().execute(
            "INSERT OR IGNORE INTO accounts (id, name, token, created) VALUES (?, ?, ?, ?)",
            params![
                random_hex::<16>()?,
                name,
                code.token_hash(),
                crate::text::now()
            ],
        )?;
        if added == 0 {
            bail!("there already is an account named {name}");
        }
        Ok(())
    }

    pub fn list(&self) -> Result<Vec<(String, i64)>> {
        Ok(self
            .db()
            .prepare("SELECT name, created FROM accounts ORDER BY name")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Deletes an account and everything it stored.
    pub fn remove(&self, name: &str) -> Result<()> {
        let id: Option<String> = self
            .db()
            .query_row(
                "DELETE FROM accounts WHERE name = ? RETURNING id",
                [name],
                |r| r.get(0),
            )
            .optional()?;
        let Some(id) = id else {
            bail!("there is no account named {name}");
        };
        match fs::remove_dir_all(self.store_dir(&id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    /// The account that a token hash belongs to.
    pub fn find(&self, token_hash: &str) -> Result<Option<String>> {
        Ok(self
            .db()
            .prepare_cached("SELECT id FROM accounts WHERE token = ?")?
            .query_row([token_hash], |r| r.get(0))
            .optional()?)
    }

    pub fn store_dir(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_is_found_by_its_token_until_it_is_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let accounts = Accounts::open(tmp.path()).unwrap();
        let code = accounts.add("ada").unwrap();
        assert!(accounts.add("ada").is_err());
        let other = accounts.add("bob").unwrap();
        let id = accounts.find(&code.token_hash()).unwrap().unwrap();
        assert_ne!(accounts.find(&other.token_hash()).unwrap().unwrap(), id);
        assert_eq!(accounts.find(&code.token()).unwrap(), None);
        fs::create_dir_all(accounts.store_dir(&id)).unwrap();
        accounts.remove("ada").unwrap();
        assert_eq!(accounts.find(&code.token_hash()).unwrap(), None);
        assert!(!accounts.store_dir(&id).exists());
        assert!(accounts.remove("ada").is_err());
        assert_eq!(accounts.list().unwrap().len(), 1);
    }
}
