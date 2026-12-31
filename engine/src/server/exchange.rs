//! Keeps a store in step with the account's other engines, through a relay.
//!
//! What is new here goes out in sealed records, one project each, and what others
//! sent comes in. The relay is not trusted with more than carrying them: records and
//! keys that it changed, moved or made up are refused. It can hold records back.
use super::store::{Sent, Store, insert};
use crate::client::tls;
use crate::code::{Code, Pass, random, random_hex, unhex};
use crate::crypto::{self, Identity, Key};
use crate::harness::Kind;
use crate::relay::{
    Added, After, Join, MAX_RECORD, NewPass, NewScope, Renewed, Role, Shared, Withdraw, Wrapped,
    records,
};
use crate::text::{date, plural};
use crate::wire::{Failure, Link, LinkStatus, PassFor, PassRequest, Passage, SessionPart};
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// One record holds about this much text.
const RECORD_BYTES: usize = 512 * 1024;
const RECORD_PASSAGES: usize = 2_000;
const PATIENCE: Duration = Duration::from_secs(120);
/// Somebody else can change a project while we are at it.
const TRIES: usize = 3;

/// What is inside a sealed record. Later kinds get a name of their own.
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Record {
    Sessions { sessions: Vec<SessionPart> },
}

#[derive(Default)]
pub struct Outcome {
    pub sent: usize,
    pub received: usize,
    /// What went wrong with single projects. The others are fine.
    pub trouble: Vec<String>,
}

// --- Talking to the relay --------------------------------------------------

/// The relay answered, but not with what we asked for.
#[derive(Debug)]
struct Refused(u16, String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "the relay says: {}", self.1)
    }
}

impl std::error::Error for Refused {}

fn refused_with(why: &anyhow::Error, status: u16) -> bool {
    why.downcast_ref::<Refused>().is_some_and(|r| r.0 == status)
}

struct Remote {
    agent: ureq::Agent,
    link: Link,
}

impl Remote {
    fn new(link: &Link) -> Remote {
        let agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            // The token must not follow a redirect to somewhere else.
            .max_redirects(0)
            .max_redirects_will_error(false)
            .timeout_global(Some(PATIENCE))
            .tls_config(tls())
            .build()
            .into();
        Remote {
            agent,
            link: link.clone(),
        }
    }

    fn ask(&self, path: &str, body: Option<Vec<u8>>) -> Result<Vec<u8>> {
        let url = format!("{}/relay/v1/{path}", self.link.address);
        let bearer = format!("Bearer {}", self.link.token);
        let answer = match body {
            Some(body) => {
                let request = self.agent.post(url).header("authorization", bearer);
                request
                    .header("content-type", "application/json")
                    .send(&body[..])
            }
            None => self.agent.get(url).header("authorization", bearer).call(),
        };
        let mut answer =
            answer.with_context(|| format!("no answer from the relay at {}", self.link.address))?;
        let status = answer.status();
        let body = answer
            .body_mut()
            .with_config()
            .limit(64 * 1024 * 1024)
            .read_to_vec()
            .context("the relay stopped in the middle of its answer")?;
        if status.is_success() {
            return Ok(body);
        }
        let why = serde_json::from_slice::<Failure>(&body).map_or_else(
            |_| format!("HTTP {}", status.as_u16()),
            // It may be anyone, so it does not get to write a letter.
            |f| f.error.chars().take(200).collect(),
        );
        Err(Refused(status.as_u16(), why).into())
    }

    fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        serde_json::from_slice(&self.ask(path, None)?).context("this does not answer like a relay")
    }

    fn post<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T> {
        let answer = self.ask(path, Some(serde_json::to_vec(body)?))?;
        serde_json::from_slice(&answer).context("this does not answer like a relay")
    }
}

// --- What the store keeps about it -----------------------------------------

fn saved(db: &Connection) -> Result<Option<Link>> {
    let text: Option<String> = db
        .prepare_cached("SELECT value FROM meta WHERE key = 'link'")?
        .query_row([], |r| r.get(0))
        .optional()?;
    Ok(text.map(|t| serde_json::from_str(&t)).transpose()?)
}

fn change<T>(store: &Store, work: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
    let mut db = store.writer();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let out = work(&tx)?;
    tx.commit()?;
    Ok(out)
}

/// Everything of ours counts as unsent again. Pulling then ticks off what the relay
/// already has, so little of it really goes out twice.
fn start_over(store: &Store, tx: &Transaction) -> Result<()> {
    tx.execute("DELETE FROM scope_keys", [])?;
    tx.execute("DELETE FROM scopes", [])?;
    tx.execute(
        "INSERT OR IGNORE INTO unsent
         SELECT p.id FROM passages p JOIN sessions s ON s.id = p.session WHERE s.author = ?",
        [store.account()],
    )?;
    Ok(())
}

/// Returns false when the relay wants an invite first.
pub fn link(store: &Store, link: &Link, invite: Option<String>) -> Result<bool> {
    let me = Identity::new(&secret(link)?)?;
    let member = me.id;
    match Remote::new(link).post::<()>(
        "join",
        &Join {
            member,
            invite: invite.clone(),
        },
    ) {
        Err(why) if refused_with(&why, 403) && invite.is_none() => return Ok(false),
        other => other?,
    }
    change(store, |tx| {
        let same = saved(tx)?.is_some_and(|l| {
            l.address == link.address && l.secret == link.secret && l.pass == link.pass
        });
        if !same {
            start_over(store, tx)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('link', ?)",
            [serde_json::to_string(link)?],
        )?;
        Ok(())
    })?;
    Ok(true)
}

pub fn unlink(store: &Store) -> Result<()> {
    change(store, |tx| {
        tx.execute("DELETE FROM meta WHERE key = 'link'", [])?;
        start_over(store, tx)
    })
}

pub fn status(store: &Store, trouble: Option<String>) -> Result<Option<LinkStatus>> {
    let db = store.reader();
    let Some(link) = saved(&db)? else {
        return Ok(None);
    };
    let only = link.pass.map(|p| p.project);
    let damaged: usize = db.query_row("SELECT coalesce(sum(damaged), 0) FROM scopes", [], |r| {
        r.get(0)
    })?;
    let damaged = (damaged > 0).then(|| {
        format!(
            "{} from the relay did not open and {} left out",
            plural(damaged, "record"),
            if damaged == 1 { "was" } else { "were" }
        )
    });
    Ok(Some(LinkStatus {
        address: link.address,
        unsent: db.query_row(
            "SELECT count(*) FROM unsent u JOIN passages p ON p.id = u.passage
             JOIN sessions s ON s.id = p.session WHERE ?1 IS NULL OR s.project = ?1",
            [&only],
            |r| r.get(0),
        )?,
        only,
        trouble: trouble.or(damaged),
    }))
}

fn secret(link: &Link) -> Result<Key> {
    unhex(&link.secret)
        .and_then(|s| s.try_into().ok())
        .context("the sign-in is damaged")
}

// --- One round -------------------------------------------------------------

struct Peer<'a> {
    store: &'a Store,
    remote: Remote,
    me: Identity,
    pass: Option<PassFor>,
}

struct Batch {
    ids: Vec<i64>,
    sessions: Vec<SessionPart>,
}

/// Sends and fetches everything that is new. `None` without a relay.
pub fn run(store: &Store) -> Result<Option<Outcome>> {
    let Some(peer) = Peer::of(store)? else {
        return Ok(None);
    };
    let mut out = Outcome::default();
    for _ in 1..TRIES {
        match peer.round(&mut out) {
            Err(why) if refused_with(&why, 409) => {}
            other => return other.map(|()| Some(out)),
        }
    }
    peer.round(&mut out)?;
    Ok(Some(out))
}

impl Peer<'_> {
    fn of(store: &Store) -> Result<Option<Peer<'_>>> {
        let Some(link) = saved(&store.reader())? else {
            return Ok(None);
        };
        Ok(Some(Peer {
            store,
            me: Identity::new(&secret(&link)?)?,
            pass: link.pass.clone(),
            remote: Remote::new(&link),
        }))
    }

    /// The relay only gets to list projects whose owner we know from elsewhere.
    fn expects(&self, shared: &Shared) -> bool {
        match &self.pass {
            Some(pass) => shared.scope == pass.scope && shared.owner == pass.owner,
            None => shared.owner == self.me.id && shared.role == Role::Owner,
        }
    }

    fn holds(&self, scope: &str, project: &str) -> bool {
        match &self.pass {
            Some(pass) => pass.project == project && pass.scope == scope,
            None => self.me.scope_of(project) == scope,
        }
    }

    fn round(&self, out: &mut Outcome) -> Result<()> {
        out.trouble.clear();
        let mut shared: Vec<Shared> = self.remote.get("scopes")?;
        shared.retain(|s| self.expects(s));
        self.forget_missing(&shared)?;
        let mut ready = HashMap::new();
        for s in shared {
            let done = self.fetch(&s, out);
            let is_fine = done.is_ok();
            done.or_else(|why| self.note(why, out))?;
            ready.insert(s.scope.clone(), is_fine.then_some(s));
        }
        for project in self.unsent_projects()? {
            if let Err(why) = self.send(&project, &mut ready, out) {
                self.note(why, out)?;
            }
        }
        Ok(())
    }

    /// Trouble with one project does not stop the others, unless it is the relay.
    fn note(&self, why: anyhow::Error, out: &mut Outcome) -> Result<()> {
        let is_about_one = match why.downcast_ref::<Refused>() {
            Some(Refused(status, _)) => matches!(status, 400 | 403 | 404 | 410),
            None => why.is::<Distrust>(),
        };
        if !is_about_one {
            return Err(why);
        }
        out.trouble.push(format!("{why:#}"));
        Ok(())
    }

    /// The relay lost a project, so ours goes out again. The keys stay: with old ones
    /// forgotten, the relay could bring one back that a removed pass still has.
    fn forget_missing(&self, shared: &[Shared]) -> Result<()> {
        let there: HashSet<&str> = shared.iter().map(|s| s.scope.as_str()).collect();
        if self
            .pass
            .as_ref()
            .is_some_and(|p| !there.contains(p.scope.as_str()))
        {
            bail!("this pass is no longer valid. What it brought stays on this device");
        }
        let known: Vec<String> = {
            let db = self.store.reader();
            db.prepare_cached("SELECT id FROM scopes")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        for scope in known.iter().filter(|s| !there.contains(s.as_str())) {
            change(self.store, |tx| self.send_again(tx, scope))?;
        }
        Ok(())
    }

    fn send_again(&self, tx: &Transaction, scope: &str) -> Result<()> {
        tx.execute(
            "UPDATE scopes SET seen = 0, seen_id = '' WHERE id = ?",
            [scope],
        )?;
        let mut projects =
            tx.prepare_cached("SELECT DISTINCT project FROM sessions WHERE author = ?")?;
        let projects: Vec<String> = projects
            .query_map([self.store.account()], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for project in projects.iter().filter(|p| self.holds(scope, p)) {
            tx.execute(
                "INSERT OR IGNORE INTO unsent
                 SELECT p.id FROM passages p JOIN sessions s ON s.id = p.session
                 WHERE s.author = ? AND s.project = ?",
                [self.store.account(), project],
            )?;
        }
        Ok(())
    }

    /// Takes over the project's keys, once it is sure that the owner made them.
    fn learn(&self, shared: &Shared) -> Result<()> {
        let mut new: Vec<(u32, Key)> = Vec::new();
        let have = self.keys(&shared.scope)?;
        for Wrapped { epoch, key } in &shared.keys {
            if !have.contains_key(epoch) {
                let key = self
                    .me
                    .unwrap(&shared.owner, &shared.scope, *epoch, key)
                    .map_err(|why| Distrust(why.to_string()))?;
                new.push((*epoch, key));
            }
        }
        if have
            .keys()
            .max()
            .is_some_and(|newest| *newest > shared.epoch)
        {
            return Err(Distrust(
                "the relay went back to a key from before a pass was removed, so nothing is \
                 sent. In that project, run `lore-engine pass remove --unknown`"
                    .into(),
            )
            .into());
        }
        if !have.contains_key(&shared.epoch) && !new.iter().any(|(e, _)| *e == shared.epoch) {
            return Err(Distrust("the relay has not passed on the newest key".into()).into());
        }
        change(self.store, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO scopes (id, owner, seen, seen_id) VALUES (?, ?, 0, '')",
                [&shared.scope, &shared.owner],
            )?;
            for (epoch, key) in &new {
                tx.execute(
                    "INSERT OR IGNORE INTO scope_keys (scope, epoch, key) VALUES (?, ?, ?)",
                    params![shared.scope, epoch, key],
                )?;
            }
            Ok(())
        })
    }

    fn keys(&self, scope: &str) -> Result<HashMap<u32, Key>> {
        let db = self.store.reader();
        Ok(db
            .prepare_cached("SELECT epoch, key FROM scope_keys WHERE scope = ?")?
            .query_map([scope], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }

    fn seen(&self, scope: &str) -> Result<After> {
        let db = self.store.reader();
        Ok(db
            .prepare_cached("SELECT seen, seen_id FROM scopes WHERE id = ?")?
            .query_row([scope], |r| {
                Ok(After {
                    seq: r.get(0)?,
                    id: r.get(1)?,
                })
            })?)
    }

    // --- In ---

    fn fetch(&self, shared: &Shared, out: &mut Outcome) -> Result<()> {
        self.learn(shared)?;
        let scope = &shared.scope;
        let keys = self.keys(scope)?;
        let mut started_over = false;
        loop {
            let seen = self.seen(scope)?;
            if seen.seq == shared.head && seen.id == shared.head_id {
                return Ok(());
            }
            let path = format!("scopes/{scope}/records?seq={}&id={}", seen.seq, seen.id);
            let page = match self.remote.ask(&path, None) {
                // It was set back to an older copy, say.
                Err(why) if refused_with(&why, 410) && !started_over => {
                    started_over = true;
                    change(self.store, |tx| self.send_again(tx, scope))?;
                    continue;
                }
                page => page?,
            };
            let page = records(&page)?;
            let Some((last, _)) = page.last() else {
                return Ok(());
            };
            if last.seq <= seen.seq {
                return Err(Distrust("the relay goes around in circles".into()).into());
            }
            let (last_seq, last_id) = (last.seq, last.id.clone());
            let mut parts = Vec::new();
            let mut damaged = 0;
            for (head, sealed) in &page {
                let epoch = crypto::epoch_of(sealed).ok();
                if epoch.is_some_and(|e| e > shared.epoch) {
                    // Sealed with a key that came after we asked. The next round has it.
                    return Err(Refused(409, "the project has a new key".into()).into());
                }
                let key = epoch.and_then(|e| keys.get(&e));
                match key.and_then(|k| self.unseal(k, scope, &head.id, &head.author, sealed)) {
                    Some(sessions) => parts.push((&head.author, sessions)),
                    None => damaged += 1,
                }
            }
            out.received += change(self.store, |tx| {
                let mut added = 0;
                for (author, sessions) in parts {
                    // Our other devices are us. Folders of others are not ours, whatever
                    // they say, and recall also goes by folder.
                    let ours = *author == self.me.id;
                    for mut part in sessions {
                        let author = if ours {
                            self.store.account()
                        } else {
                            part.root = format!("{author}:{}", part.root);
                            author
                        };
                        added += insert(tx, author, &part, Sent::Yes)?;
                    }
                }
                tx.execute(
                    "UPDATE scopes SET seen = ?, seen_id = ?, damaged = damaged + ? WHERE id = ?",
                    params![last_seq, last_id, damaged, scope],
                )?;
                Ok(added)
            })?;
        }
    }

    /// `None` when it was not made for this place, or is not fit to be stored.
    fn unseal(
        &self,
        key: &Key,
        scope: &str,
        id: &str,
        author: &str,
        sealed: &[u8],
    ) -> Option<Vec<SessionPart>> {
        let text = crypto::open(key, &place(scope, id, author), sealed).ok()?;
        let Record::Sessions { sessions } = serde_json::from_slice(&text).ok()?;
        // Someone with a key to one project has no say in the others.
        let fits = sessions.iter().all(|part| {
            self.holds(scope, &part.project)
                && part
                    .passages
                    .iter()
                    .all(|p| p.text.len() <= crate::wire::MAX_PASSAGE_BYTES)
        });
        fits.then_some(sessions)
    }

    // --- Out ---

    fn unsent_projects(&self) -> Result<Vec<String>> {
        let db = self.store.reader();
        let mut all: Vec<String> = db
            .prepare_cached(
                "SELECT DISTINCT s.project FROM unsent u JOIN passages p ON p.id = u.passage
                 JOIN sessions s ON s.id = p.session",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        // Everything else that happens in a sandbox stays there.
        if let Some(pass) = &self.pass {
            all.retain(|p| *p == pass.project);
        }
        Ok(all)
    }

    /// The project at the relay, which hears of it now if it had not before.
    fn start(&self, project: &str) -> Result<Shared> {
        let scope = self.me.scope_of(project);
        let (epoch, key) = match self.keys(&scope)?.into_iter().max_by_key(|(e, _)| *e) {
            Some(newest) => newest,
            None => (0, random()?),
        };
        let new = NewScope {
            key: self.me.wrap(&self.me.id, &scope, epoch, &key)?,
            scope: scope.clone(),
            epoch,
        };
        let shared: Shared = self.remote.post("scopes", &new)?;
        if shared.scope != scope || !self.expects(&shared) {
            return Err(Distrust("the relay answers with another project".into()).into());
        }
        // The key is the relay's answer and not ours, since another device may have
        // been first.
        self.learn(&shared)?;
        Ok(shared)
    }

    fn send(
        &self,
        project: &str,
        ready: &mut HashMap<String, Option<Shared>>,
        out: &mut Outcome,
    ) -> Result<()> {
        let scope = match &self.pass {
            Some(pass) => pass.scope.clone(),
            None => self.me.scope_of(project),
        };
        if !ready.contains_key(&scope) {
            let shared = self.start(project)?;
            self.fetch(&shared, out)?;
            ready.insert(scope.clone(), Some(shared));
        }
        let Some(shared) = &ready[&scope] else {
            // Fetching it went wrong, which was noted.
            return Ok(());
        };
        if shared.role == Role::Read {
            return change(self.store, |tx| {
                tx.execute("DELETE FROM unsent", [])?;
                Ok(())
            });
        }
        let key = *self
            .keys(&scope)?
            .get(&shared.epoch)
            .context("the project's key is gone")?;
        let mut after = 0;
        while let Some(batch) = self.next(project, after)? {
            after = batch.ids.last().copied().unwrap_or(i64::MAX);
            let id = random_hex::<16>()?;
            let count = batch.ids.len();
            let text = serde_json::to_vec(&Record::Sessions {
                sessions: batch.sessions,
            })?;
            let sealed = crypto::seal(&key, shared.epoch, &place(&scope, &id, &self.me.id), &text)?;
            anyhow::ensure!(sealed.len() <= MAX_RECORD, "a record is too large to send");
            let added = self
                .remote
                .ask(&format!("scopes/{scope}/records/{id}"), Some(sealed))?;
            let added: Added =
                serde_json::from_slice(&added).context("this does not answer like a relay")?;
            change(self.store, |tx| {
                let mut done = tx.prepare_cached("DELETE FROM unsent WHERE passage = ?")?;
                for id in &batch.ids {
                    done.execute([id])?;
                }
                // Nobody was in between, so there is no need to fetch our own record.
                tx.execute(
                    "UPDATE scopes SET seen = ?1, seen_id = ?2 WHERE id = ?3 AND seen = ?1 - 1",
                    params![added.seq, id, scope],
                )?;
                Ok(())
            })?;
            out.sent += count;
        }
        Ok(())
    }

    fn next(&self, project: &str, after: i64) -> Result<Option<Batch>> {
        let db = self.store.reader();
        let mut rows = db.prepare_cached(
            "SELECT p.id, p.session, p.kind, p.at, p.text,
                    s.harness, s.native, s.root, s.cwd, s.title
             FROM unsent u CROSS JOIN passages p ON p.id = u.passage
             JOIN sessions s ON s.id = p.session
             WHERE u.passage > ? AND s.project = ? ORDER BY u.passage LIMIT ?",
        )?;
        let mut rows = rows.query(params![after, project, RECORD_PASSAGES])?;
        let mut ids = Vec::new();
        let mut sessions: Vec<SessionPart> = Vec::new();
        let mut place: HashMap<i64, usize> = HashMap::new();
        let mut bytes = 0;
        while bytes < RECORD_BYTES
            && let Some(r) = rows.next()?
        {
            let text: String = r.get(4)?;
            bytes += text.len();
            ids.push(r.get(0)?);
            let session: i64 = r.get(1)?;
            let at = match place.get(&session) {
                Some(at) => *at,
                None => {
                    sessions.push(SessionPart {
                        harness: r.get(5)?,
                        native: r.get(6)?,
                        project: project.into(),
                        root: r.get(7)?,
                        cwd: r.get(8)?,
                        title: r.get(9)?,
                        opening: None,
                        passages: Vec::new(),
                    });
                    place.insert(session, sessions.len() - 1);
                    sessions.len() - 1
                }
            };
            sessions[at].passages.push(Passage {
                kind: Kind::from_id(r.get_ref(2)?.as_str()?),
                at: r.get(3)?,
                text,
            });
        }
        Ok((!ids.is_empty()).then_some(Batch { ids, sessions }))
    }

    // --- Passes ---

    /// The project at the relay with all its keys, for its owner.
    fn mine(&self, project: &str) -> Result<Shared> {
        if self.pass.is_some() {
            bail!("this device has a pass itself, so it cannot give any out");
        }
        self.start(project)
    }

    /// The passes at the relay. Those without a name are not known to be the owner's:
    /// the relay could list anyone, or somebody whose pass was removed.
    fn passes(&self, shared: &Shared) -> Result<Vec<(Option<String>, crate::relay::Pass)>> {
        let scope = &shared.scope;
        let newest = self.keys(scope)?.into_keys().max().unwrap_or(0);
        let epoch = newest.max(shared.epoch);
        let passes: Vec<crate::relay::Pass> = self.remote.get(&format!("scopes/{scope}/passes"))?;
        Ok(passes
            .into_iter()
            .map(|p| (self.me.open_name(scope, epoch, &p.member, &p.name).ok(), p))
            .collect())
    }

    fn add_pass(&self, project: &str, name: &str, role: Role) -> Result<String> {
        if name.is_empty() || name.len() > 100 || name.chars().any(char::is_control) {
            bail!("give the pass a short name");
        }
        let shared = self.mine(project)?;
        if self
            .passes(&shared)?
            .iter()
            .any(|(n, _)| n.as_deref() == Some(name))
        {
            bail!("there already is a pass named {name}");
        }
        let code = Code::new()?;
        let link = Link {
            address: self.remote.link.address.clone(),
            token: code.relay_token(),
            secret: code.identity(),
            pass: None,
        };
        let member = Identity::new(&secret(&link)?)?.id;
        let mut keys = Vec::new();
        for (epoch, key) in self.keys(&shared.scope)? {
            keys.push(Wrapped {
                epoch,
                key: self.me.wrap(&member, &shared.scope, epoch, &key)?,
            });
        }
        let path = format!("scopes/{}/passes", shared.scope);
        self.remote.post::<()>(
            &path,
            &NewPass {
                name: self
                    .me
                    .seal_name(&shared.scope, shared.epoch, &member, name)?,
                member,
                token_hash: crate::code::sha256_hex(link.token.as_bytes()),
                role,
                keys,
            },
        )?;
        let opens = PassFor {
            scope: shared.scope,
            owner: self.me.id.clone(),
            project: project.into(),
        };
        Pass::new(&code, &link.address, opens).reveal()
    }

    fn remove_pass(&self, project: &str, name: Option<&str>) -> Result<String> {
        // Straight from the relay, since `learn` stops where a pass came back.
        let scope = self.me.scope_of(project);
        let all: Vec<Shared> = self.remote.get("scopes")?;
        let shared = all
            .into_iter()
            .find(|s| s.scope == scope && self.pass.is_none() && self.expects(s))
            .context("this project has no passes")?;
        let passes = self.passes(&shared)?;
        let unknown = passes.iter().filter(|(n, _)| n.is_none()).count();
        match name {
            Some(name) if !passes.iter().any(|(n, _)| n.as_deref() == Some(name)) => {
                bail!("this project has no pass named {name}");
            }
            None if unknown == 0 => bail!("this engine knows all passes of this project"),
            _ => {}
        }
        let newest = self.keys(&scope)?.into_keys().max().unwrap_or(0);
        let epoch = newest.max(shared.epoch) + 1;
        let key: Key = random()?;
        let mut ask = Withdraw {
            members: Vec::new(),
            epoch,
            left: vec![Renewed {
                key: self.me.wrap(&self.me.id, &scope, epoch, &key)?,
                member: self.me.id.clone(),
                name: String::new(),
            }],
        };
        for (known, pass) in passes {
            match known {
                Some(known) if Some(known.as_str()) != name => ask.left.push(Renewed {
                    key: self.me.wrap(&pass.member, &scope, epoch, &key)?,
                    name: self.me.seal_name(&scope, epoch, &pass.member, &known)?,
                    member: pass.member,
                }),
                // Nobody unknown gets the new key, whatever else was asked for.
                _ => ask.members.push(pass.member),
            }
        }
        self.remote
            .post::<()>(&format!("scopes/{scope}/withdraw"), &ask)?;
        Ok(match unknown {
            0 => String::new(),
            n => format!("Passes removed that this engine does not know: {n}.\n"),
        })
    }
}

/// Lists, makes or removes passes, and returns what to show.
pub fn passes(store: &Store, ask: &PassRequest) -> Result<String> {
    let Some(peer) = Peer::of(store)? else {
        bail!("this engine is not linked to a relay yet. Run `lore-engine link <address>`");
    };
    let once = || match ask {
        PassRequest::Add {
            project,
            name,
            read_only,
        } => {
            let role = if *read_only { Role::Read } else { Role::Write };
            peer.add_pass(project, name.trim(), role)
        }
        PassRequest::List { project } => {
            let mut out = String::new();
            for (name, p) in peer.passes(&peer.mine(project)?)? {
                let what = match p.role {
                    Role::Read => "reads",
                    _ => "reads and writes",
                };
                let name = name.as_deref().unwrap_or("not known to this engine");
                out += &format!("{}  {name} ({what})\n", date(p.created));
            }
            Ok(out)
        }
        PassRequest::Remove { project, name } => peer.remove_pass(project, name.as_deref()),
    };
    for _ in 1..TRIES {
        match once() {
            Err(why) if refused_with(&why, 409) => {}
            other => return other,
        }
    }
    once()
}

/// Ties a sealed record to its project, its number and who wrote it.
fn place(scope: &str, id: &str, author: &str) -> Vec<u8> {
    crypto::context(&[
        scope.as_bytes(),
        b"records",
        b"data",
        id.as_bytes(),
        author.as_bytes(),
    ])
}

/// The relay did something that a working one does not do.
#[derive(Debug)]
struct Distrust(String);

impl std::fmt::Display for Distrust {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Distrust {}

#[cfg(test)]
mod tests {
    use super::super::store::tests::{KEY, part};
    use super::*;

    #[test]
    fn a_key_to_one_project_gives_no_say_in_others() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(tmp.path(), "a", KEY, None).unwrap();
        let link = Link {
            address: "http://127.0.0.1:1".into(),
            token: String::new(),
            secret: KEY.into(),
            pass: None,
        };
        let peer = Peer {
            store: &store,
            remote: Remote::new(&link),
            me: Identity::new(&secret(&link).unwrap()).unwrap(),
            pass: None,
        };
        let scope = peer.me.scope_of("widgets");
        let key = [5; 32];
        let opens = |sessions: Vec<SessionPart>| {
            let text = serde_json::to_vec(&Record::Sessions { sessions }).unwrap();
            let sealed = crypto::seal(&key, 0, &place(&scope, "1", "someone"), &text).unwrap();
            peer.unseal(&key, &scope, "1", "someone", &sealed).is_some()
        };
        let said = |project| part("s1", project, &[(Kind::User, 1, "so")]);
        assert!(opens(vec![said("widgets")]));
        assert!(!opens(vec![said("gadgets")]));
        assert!(!opens(vec![said("widgets"), said("gadgets")]));
        let long = "x".repeat(crate::wire::MAX_PASSAGE_BYTES + 1);
        assert!(!opens(vec![part(
            "s1",
            "widgets",
            &[(Kind::User, 1, &long)]
        )]));
    }
}
