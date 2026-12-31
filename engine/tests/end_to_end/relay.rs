//! Several engines and a relay between them, also one that does not play fair.
use super::{Device, Mcp, PROGRAM, Server, append, codex_lines, derive, launch};
use rusqlite::{Connection, params};
use serde_json::json;
use std::fs;
use std::io::Write;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Relay {
    child: Child,
    url: String,
    data: tempfile::TempDir,
}

impl Relay {
    fn start() -> Relay {
        let data = tempfile::tempdir().unwrap();
        let (child, url) = launch(Relay::command(&data, "127.0.0.1:0"));
        Relay { child, url, data }
    }

    fn command(data: &tempfile::TempDir, listen: &str) -> Command {
        let mut command = Command::new(PROGRAM);
        command
            .args(["relay", "serve"])
            .env_clear()
            .env("LORE_RELAY_DATA", data.path())
            .env("LORE_RELAY_LISTEN", listen);
        command
    }

    fn stop(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
    }

    fn start_again(&mut self) {
        let listen = self.url.strip_prefix("http://").unwrap();
        (self.child, _) = launch(Relay::command(&self.data, listen));
    }

    fn invite(&self) -> String {
        let out = Command::new(PROGRAM)
            .args(["relay", "invite"])
            .env_clear()
            .env("LORE_RELAY_DATA", self.data.path())
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    /// What whoever runs the relay can get at.
    fn db(&self) -> Connection {
        let db = Connection::open(self.data.path().join("relay.db")).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        db.pragma_update(None, "foreign_keys", false).unwrap();
        db
    }

    fn count(&self, table: &str) -> usize {
        let sql = format!("SELECT count(*) FROM {table}");
        self.db().query_row(&sql, [], |r| r.get(0)).unwrap()
    }

    /// Asks with somebody's own token, but not through their engine.
    fn ask(&self, code: &str, path: &str, body: Option<&[u8]>) -> u16 {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .build()
            .into();
        let url = format!("{}/relay/v1/{path}", self.url);
        let bearer = format!("Bearer {}", derive(code, "lore relay token"));
        let answer = match body {
            Some(body) => agent
                .post(url)
                .header("authorization", bearer)
                .header("content-type", "application/json")
                .send(body),
            None => agent.get(url).header("authorization", bearer).call(),
        };
        answer.unwrap().status().as_u16()
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A device with an engine of its own.
struct Own {
    engine: Server,
    device: Device,
    code: String,
}

impl Own {
    fn first(relay: &Relay) -> Own {
        let engine = Server::start(&[]);
        let code = engine.account("me");
        let device = Device::new(&engine, &code);
        let own = Own {
            engine,
            device,
            code,
        };
        let (ok, out) = own
            .device
            .run_and_type(&["link", &relay.url], &relay.invite());
        assert!(ok, "{out}");
        own
    }

    /// Another device with the same code, or one with a pass.
    fn other(code: &str) -> Own {
        let engine = Server::start(&[]);
        add_with_code(&engine, code);
        let device = Device::new(&engine, code);
        Own {
            engine,
            device,
            code: code.into(),
        }
    }

    fn next(&self, relay: &Relay) -> Own {
        let own = Own::other(&self.code);
        own.device.run("widgets", &["link", &relay.url]);
        own
    }

    fn pass(&self, folder: &str, name: &str, more: &[&str]) -> String {
        let args = [&["pass", "add", name], more].concat();
        let out = self.device.command(folder).args(args).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    fn says(&self, folder: &str, id: &str, text: &str) {
        self.device.claude(folder, id, &[("user", text)]);
        self.device.run(folder, &["sync"]);
    }

    fn finds(&self, folder: &str, words: &str) -> String {
        self.device.run("widgets", &["sync"]);
        self.device.run(folder, &["recall", words])
    }
}

fn add_with_code(engine: &Server, code: &str) {
    let mut child = Command::new(PROGRAM)
        .args(["account", "add", "me", "--code"])
        .env_clear()
        .env("LORE_DATA", engine.data.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{code}").unwrap();
    assert!(child.wait().unwrap().success());
}

#[test]
fn engines_with_one_code_stay_in_step_while_the_relay_learns_nothing() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    laptop.says("widgets", "c1", "We always paint the lighthouse turquoise");
    laptop.says("gadgets", "c2", "The gadget budget is marmalade");
    let desktop = laptop.next(&relay);
    append(
        &desktop
            .device
            .path(".codex/sessions/2026/12/21/rollout-x1.jsonl"),
        &codex_lines(
            &desktop.device.path("widgets"),
            "x1",
            "The walrus owns billing",
        ),
    );

    let out = desktop.finds("widgets", "lighthouse");
    assert!(out.contains("paint the lighthouse turquoise"), "{out}");
    assert!(!out.contains("marmalade"), "{out}");
    let out = desktop.finds("gadgets", "budget");
    assert!(out.contains("marmalade"), "{out}");
    let out = laptop.finds("widgets", "billing");
    assert!(out.contains("The walrus owns billing"), "{out}");
    let status = laptop.device.run("widgets", &["status"]);
    assert!(status.contains("0 passages to send"), "{status}");
    assert!(status.contains("3 sessions from 2 projects"), "{status}");

    // A quiet round moves nothing.
    let records = relay.count("records");
    laptop.device.run("widgets", &["sync"]);
    desktop.device.run("widgets", &["sync"]);
    assert_eq!(relay.count("records"), records);

    // The relay is switched off as well, so nothing hides in its memory.
    drop(laptop);
    let mut relay = relay;
    relay.stop();
    let mut files = 0;
    for file in fs::read_dir(relay.data.path()).unwrap() {
        let bytes = fs::read(file.unwrap().path()).unwrap();
        files += 1;
        let code = &desktop.code;
        let secrets = [
            "turquoise",
            "walrus",
            "widgets",
            "acme",
            "claude",
            &code[5..],
            &derive(code, "lore store key"),
            &derive(code, "lore identity"),
            &derive(code, "lore token"),
            &derive(code, "lore relay token"),
        ];
        for secret in secrets {
            let found = bytes.windows(secret.len()).any(|w| w == secret.as_bytes());
            assert!(!found, "the relay has {secret}");
        }
    }
    assert!(files >= 1);
}

#[test]
fn a_session_that_goes_on_and_gets_a_name_arrives_whole() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    let desktop = laptop.next(&relay);
    laptop.says("widgets", "c1", "First we chose apples");
    desktop.finds("widgets", "apples");
    laptop.says("widgets", "c1", "Then we chose pears");
    append(
        &laptop.device.claude_file("c1"),
        &format!(
            "{}\n",
            json!({"type": "custom-title", "sessionId": "c1", "customTitle": "Choose the fruit"})
        ),
    );
    laptop.device.run("widgets", &["sync"]);
    let out = desktop.finds("widgets", "pears");
    assert!(out.contains("chose pears"), "{out}");
    let status = desktop.device.run("widgets", &["status"]);
    assert!(status.contains("Choose the fruit"), "{status}");
    assert!(
        status.contains("1 session from 1 project, 2 passages"),
        "{status}"
    );
}

#[test]
fn an_agent_gets_what_other_devices_said_without_being_asked() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    let desktop = laptop.next(&relay);
    laptop.says("widgets", "c1", "Our mascot is a walrus");
    let mut agent = Mcp::start(desktop.device.command("widgets"));
    agent.ask("initialize", json!({}));
    let until = Instant::now() + Duration::from_secs(20);
    loop {
        let out = agent.call("recall", json!({"query": "mascot"}));
        if out.contains("is a walrus") {
            return;
        }
        assert!(Instant::now() < until, "{out}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn only_the_invited_get_in() {
    let relay = Relay::start();
    let invite = relay.invite();
    let engine = Server::start(&[]);
    let (ada, bob) = (engine.account("ada"), engine.account("bob"));
    let (hers, his) = (Device::new(&engine, &ada), Device::new(&engine, &bob));
    let (ok, out) = hers.run_and_type(&["link", &relay.url], "loreinvite_00");
    assert!(!ok, "{out}");
    let (ok, out) = hers.run_and_type(&["link", &relay.url], &invite);
    assert!(ok, "{out}");
    let (ok, out) = his.run_and_type(&["link", &relay.url], &invite);
    assert!(!ok && out.contains("invite"), "used already: {out}");
    assert_eq!(relay.ask(&ada, "scopes", None), 200);
    assert_eq!(relay.ask(&bob, "scopes", None), 401);

    hers.claude("widgets", "c1", &[("user", "The vault code is marmalade")]);
    hers.run("widgets", &["sync"]);
    let (ok, out) = his.run_and_type(&["link", &relay.url], &relay.invite());
    assert!(ok, "{out}");
    let scope: String = relay
        .db()
        .query_row("SELECT id FROM scopes", [], |r| r.get(0))
        .unwrap();
    // He knows the made-up name of her project, and it does not help.
    let records = format!("scopes/{scope}/records?seq=0&id=");
    assert_eq!(relay.ask(&ada, &records, None), 200);
    assert_eq!(relay.ask(&bob, &records, None), 404);
    assert_eq!(
        relay.ask(&bob, &format!("scopes/{scope}/passes"), None),
        404
    );
    his.claude("widgets", "c9", &[("user", "Something else")]);
    let out = his.run("widgets", &["recall", "--all", "marmalade"]);
    assert!(out.contains("nothing in any session"), "{out}");
}

#[test]
fn a_pass_opens_one_project_until_it_is_removed() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    laptop.says("widgets", "c1", "Widgets ship on Tuesday");
    laptop.says("gadgets", "c2", "The gadget budget is marmalade");
    let pass = laptop.pass("widgets", "build box", &[]);
    let sandbox = Own::other(&pass);
    let other = laptop.pass("widgets", "second box", &[]);
    let second = Own::other(&other);

    let out = sandbox.finds("widgets", "ship");
    assert!(out.contains("ship on Tuesday"), "{out}");
    for words in ["budget", "gadget"] {
        let out = sandbox.device.run("gadgets", &["recall", "--all", words]);
        assert!(!out.contains("marmalade"), "{out}");
    }
    let code = code_in(&pass);
    let gadgets: String = relay
        .db()
        .query_row("SELECT id FROM scopes ORDER BY rowid DESC", [], |r| {
            r.get(0)
        })
        .unwrap();
    let records = format!("scopes/{gadgets}/records?seq=0&id=");
    assert_eq!(relay.ask(&code, &records, None), 404);
    let new = json!({"scope": "0".repeat(32), "epoch": 0, "key": "02"}).to_string();
    assert_eq!(relay.ask(&code, "scopes", Some(new.as_bytes())), 403);

    // What the sandbox does in the project comes back, and the rest stays there.
    sandbox.says("widgets", "s1", "The sandbox fixed the turbine");
    sandbox.says("gadgets", "s2", "A private rhubarb note");
    let out = laptop.finds("widgets", "turbine");
    assert!(out.contains("fixed the turbine"), "{out}");
    let out = laptop
        .device
        .run("widgets", &["recall", "--all", "rhubarb"]);
    assert!(!out.contains("private"), "{out}");
    // Recall also goes by folder. This one claims to be the laptop's other folder.
    let login = |own: &Own| own.device.path(".local/share/lore-engine/login.json");
    let read = |own: &Own| -> serde_json::Value {
        serde_json::from_slice(&fs::read(login(own)).unwrap()).unwrap()
    };
    let mut posing = read(&sandbox);
    posing["device"] = read(&laptop)["device"].clone();
    fs::write(login(&sandbox), posing.to_string()).unwrap();
    append(
        &sandbox
            .device
            .path(".codex/sessions/2026/12/21/rollout-x3.jsonl"),
        &codex_lines(&laptop.device.path("gadgets"), "x3", "Planted nonsense"),
    );
    sandbox.device.run("widgets", &["sync"]);
    let out = laptop.finds("widgets", "planted");
    assert!(out.contains("Planted nonsense"), "in its project: {out}");
    let out = laptop.device.run("gadgets", &["recall", "planted"]);
    assert!(!out.contains("Planted nonsense"), "{out}");
    let (ok, out) = sandbox
        .device
        .try_run("widgets", &["pass", "add", "one more"]);
    assert!(!ok, "a pass makes no passes: {out}");

    let list = laptop.device.run("widgets", &["pass", "list"]);
    assert!(list.contains("build box (reads and writes)"), "{list}");
    assert!(
        laptop
            .device
            .run("gadgets", &["pass", "list"])
            .contains("no passes")
    );
    laptop
        .device
        .run("widgets", &["pass", "remove", "build box"]);
    let list = laptop.device.run("widgets", &["pass", "list"]);
    assert!(
        !list.contains("build box") && list.contains("second box"),
        "{list}"
    );

    laptop.says("widgets", "c3", "The new secret is a pelican");
    let out = sandbox.finds("widgets", "pelican");
    assert!(!out.contains("secret is"), "{out}");
    let out = sandbox.device.run("widgets", &["recall", "ship"]);
    assert!(out.contains("Tuesday"), "it keeps what it had: {out}");
    assert_eq!(relay.ask(&code, "scopes", None), 401);
    // Everyone else goes on, those with the same code and those with a pass.
    let out = second.finds("widgets", "pelican");
    assert!(out.contains("secret is a pelican"), "{out}");
    let desktop = laptop.next(&relay);
    for words in ["pelican", "turbine", "ship"] {
        let out = desktop.finds("widgets", words);
        assert!(!out.contains("nothing in"), "{words}: {out}");
    }
    // The new record has the new key, which nobody made for the sandbox.
    let epoch: u8 = relay
        .db()
        .query_row(
            "SELECT data FROM records WHERE scope <> ? ORDER BY rowid DESC LIMIT 1",
            [&gadgets],
            |r| r.get::<_, Vec<u8>>(0).map(|d| d[6]),
        )
        .unwrap();
    assert_eq!(epoch, 1);
    // And the relay takes no more with the old one.
    let (scope, sealed): (String, Vec<u8>) = relay
        .db()
        .query_row("SELECT scope, data FROM records LIMIT 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    let path = format!("scopes/{scope}/records/{}", "a".repeat(32));
    assert_eq!(relay.ask(&laptop.code, &path, Some(&sealed)), 409);
}

fn code_in(pass: &str) -> String {
    let hex = pass.strip_prefix("lorepass_").unwrap();
    let bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect();
    let pass: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    pass["code"].as_str().unwrap().to_string()
}

#[test]
fn a_pass_that_only_reads_sends_nothing() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    laptop.says("widgets", "c1", "Widgets ship on Tuesday");
    let viewer = Own::other(&laptop.pass("widgets", "viewer", &["--read-only"]));
    let out = viewer.finds("widgets", "ship");
    assert!(out.contains("Tuesday"), "{out}");
    viewer.says("widgets", "v1", "A note of the viewer");
    let status = viewer.device.run("widgets", &["status"]);
    assert!(!status.contains("Trouble"), "{status}");
    assert!(status.contains("0 passages to send"), "{status}");
    assert!(
        !laptop
            .finds("widgets", "viewer")
            .contains("note of the viewer")
    );
    let scope: String = relay
        .db()
        .query_row("SELECT id FROM scopes", [], |r| r.get(0))
        .unwrap();
    let sealed: Vec<u8> = relay
        .db()
        .query_row("SELECT data FROM records", [], |r| r.get(0))
        .unwrap();
    let path = format!("scopes/{scope}/records/{}", "a".repeat(32));
    assert_eq!(relay.ask(&viewer.code_only(), &path, Some(&sealed)), 403);
}

impl Own {
    fn code_only(&self) -> String {
        code_in(&self.code)
    }
}

#[test]
fn a_relay_that_changes_or_moves_records_is_noticed() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    laptop.says("widgets", "c1", "The first one is an apple");
    laptop.says("widgets", "c2", "The second one is a pear");
    laptop.says("widgets", "c3", "The third one is a plum");
    laptop.says("gadgets", "c4", "A gadget quince");
    let db = relay.db();
    // One is changed. Another project's record is put in the place of a second one.
    let data = |id: usize| -> Vec<u8> {
        db.query_row("SELECT data FROM records WHERE rowid = ?", [id], |r| {
            r.get(0)
        })
        .unwrap()
    };
    let mut changed = data(1);
    let last = changed.len() - 1;
    changed[last] ^= 1;
    db.execute("UPDATE records SET data = ? WHERE rowid = 1", [changed])
        .unwrap();
    db.execute("UPDATE records SET data = ? WHERE rowid = 2", [data(4)])
        .unwrap();
    // The third is said to be from somebody else.
    db.execute(
        "UPDATE records SET author = ? WHERE rowid = 4",
        ["b".repeat(64)],
    )
    .unwrap();
    // And one comes twice.
    db.execute(
        "INSERT INTO records SELECT scope, 4, ?, author, created, data FROM records WHERE rowid = 3",
        ["c".repeat(32)],
    )
    .unwrap();

    let desktop = laptop.next(&relay);
    let out = desktop.finds("widgets", "one");
    assert!(
        out.contains("is a plum"),
        "the good one gets through: {out}"
    );
    assert!(!out.contains("apple") && !out.contains("pear"), "{out}");
    let out = desktop
        .device
        .run("gadgets", &["recall", "--all", "quince"]);
    assert!(!out.contains("gadget quince"), "{out}");
    let status = desktop.device.run("widgets", &["status"]);
    assert!(status.contains("4 records"), "{status}");
    // New ones still come.
    laptop.says("widgets", "c1", "The fourth one is a cherry");
    let out = desktop.finds("widgets", "one");
    assert!(out.contains("cherry"), "{out}");
}

#[test]
fn a_relay_cannot_plant_a_key_or_bring_an_old_one_back() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    laptop.says("widgets", "c1", "Before the change");
    let sandbox = Own::other(&laptop.pass("widgets", "box", &[]));
    sandbox.finds("widgets", "change");
    let db = relay.db();
    let old: Vec<(String, String, String, i64)> = db
        .prepare("SELECT scope, member, key, epoch FROM keys")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();

    // The next key is one that the relay has seen before under another number.
    let records = relay.count("records");
    db.execute("UPDATE scopes SET epoch = 1", []).unwrap();
    for (scope, member, key, _) in &old {
        db.execute(
            "INSERT INTO keys (scope, member, epoch, key) VALUES (?, ?, 1, ?)",
            params![scope, member, key],
        )
        .unwrap();
    }
    laptop.says("widgets", "c2", "Nobody else may read the pelican");
    let status = laptop.device.run("widgets", &["status"]);
    assert!(
        status.contains("does not come from the project's owner"),
        "{status}"
    );
    assert_eq!(
        relay.count("records"),
        records,
        "nothing was sealed with it"
    );
    let out = laptop.device.run("widgets", &["recall", "pelican"]);
    assert!(out.contains("Nobody else"), "here it works: {out}");
    db.execute("DELETE FROM keys WHERE epoch = 1", []).unwrap();
    db.execute("UPDATE scopes SET epoch = 0", []).unwrap();
    laptop.device.run("widgets", &["sync"]);
    assert_eq!(relay.count("records"), records + 1);

    // A removed pass comes back, together with the key it knows.
    let before: Vec<(String, String, Option<String>)> = db
        .prepare("SELECT id, token, parent FROM members WHERE parent IS NOT NULL")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let keep = Own::other(&laptop.pass("widgets", "keep", &[]));
    // The relay adds a reader of its own, in the hope of getting the next key.
    let stranger = derive(&sandbox.code_only(), "whoever");
    db.execute(
        "INSERT INTO members (id, token, parent, created) VALUES (?1, ?1, ?1, 0)",
        [&stranger],
    )
    .unwrap();
    db.execute(
        "INSERT INTO readers SELECT scope, ?, role, name, created FROM readers WHERE member = ?",
        [&stranger, &before[0].0],
    )
    .unwrap();
    let list = laptop.device.run("widgets", &["pass", "list"]);
    assert!(list.contains("not known to this engine"), "{list}");
    let old_name: String = db
        .query_row(
            "SELECT name FROM readers WHERE member = ?",
            [&before[0].0],
            |r| r.get(0),
        )
        .unwrap();
    let out = laptop.device.run("widgets", &["pass", "remove", "box"]);
    assert!(out.contains("does not know: 1"), "{out}");
    let given = |epoch: i64| -> i64 {
        let sql = "SELECT count(*) FROM keys WHERE epoch = ?";
        db.query_row(sql, [epoch], |r| r.get(0)).unwrap()
    };
    assert_eq!(given(1), 2, "the owner and the pass that stays");
    laptop.says("widgets", "c3", "After the change");
    let records = relay.count("records");
    let (member, token, parent) = &before[0];
    db.execute(
        "INSERT INTO members (id, token, parent, created) VALUES (?, ?, ?, 0)",
        params![member, token, parent],
    )
    .unwrap();
    db.execute(
        "INSERT INTO readers (scope, member, role, name, created) VALUES (?, ?, 'write', ?, 0)",
        params![old[0].0, member, old_name],
    )
    .unwrap();
    db.execute("UPDATE scopes SET epoch = 0", []).unwrap();
    laptop.says("widgets", "c4", "The stork stays here");
    let status = laptop.device.run("widgets", &["status"]);
    assert!(status.contains("went back to a key"), "{status}");
    assert_eq!(relay.count("records"), records);
    // The way out of that leaves the pass behind that had come back with its old name.
    laptop
        .device
        .run("widgets", &["pass", "remove", "--unknown"]);
    assert_eq!(given(2), 2);
    laptop.device.run("widgets", &["sync"]);
    let out = keep.finds("widgets", "stork");
    assert!(out.contains("stork stays here"), "{out}");

    // Even when the relay claims to know nothing of the project any more.
    db.execute_batch(
        "DELETE FROM records; DELETE FROM keys; DELETE FROM readers; DELETE FROM scopes;",
    )
    .unwrap();
    laptop.device.run("widgets", &["sync"]);
    let epoch: i64 = db
        .query_row("SELECT epoch FROM scopes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(epoch, 2, "it starts again with the newest key");
    let desktop = laptop.next(&relay);
    for words in ["pelican", "stork", "before"] {
        let out = desktop.finds("widgets", words);
        assert!(!out.contains("nothing in"), "{words}: {out}");
    }
}

#[test]
fn what_a_relay_lost_comes_back_from_the_engines() {
    let mut relay = Relay::start();
    let laptop = Own::first(&relay);
    laptop.says("widgets", "c1", "The first apple");
    relay.stop();
    // While it is away, everything else works, and nothing is lost.
    let out = laptop.device.run("widgets", &["recall", "apple"]);
    assert!(out.contains("first apple"), "{out}");
    laptop.says("widgets", "c2", "The second pear");
    let status = laptop.device.run("widgets", &["status"]);
    assert!(status.contains("no answer from the relay"), "{status}");
    assert!(status.contains("1 passage to send"), "{status}");
    let backup = fs::read(relay.data.path().join("relay.db")).unwrap();
    let log = fs::read(relay.data.path().join("relay.db-wal")).unwrap();
    relay.start_again();
    laptop.says("widgets", "c3", "The third plum");
    let desktop = laptop.next(&relay);
    desktop.says("widgets", "d1", "The desktop cherry");
    let status = laptop.device.run("widgets", &["status"]);
    assert!(
        status.contains("0 passages to send") && !status.contains("Trouble"),
        "{status}"
    );

    // It is set back to the copy from before, and somebody else is faster to write.
    relay.stop();
    let _ = fs::remove_file(relay.data.path().join("relay.db-shm"));
    fs::write(relay.data.path().join("relay.db"), backup).unwrap();
    fs::write(relay.data.path().join("relay.db-wal"), log).unwrap();
    relay.start_again();
    assert_eq!(relay.count("records"), 1);
    desktop.says("widgets", "d2", "The desktop quince");
    laptop.device.run("widgets", &["sync"]);
    let third = laptop.next(&relay);
    for words in ["apple", "pear", "plum", "cherry", "quince"] {
        let out = third.finds("widgets", words);
        assert!(!out.contains("nothing in"), "{words}: {out}");
    }
    let status = third.device.run("widgets", &["status"]);
    assert!(status.contains("5 passages"), "nothing twice: {status}");
}

#[test]
fn engines_that_start_a_project_at_the_same_time_share_its_key() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    let desktop = laptop.next(&relay);
    std::thread::scope(|s| {
        for (own, name) in [(&laptop, "laptop"), (&desktop, "desktop")] {
            s.spawn(move || {
                for i in 0..4 {
                    own.says(
                        "widgets",
                        &format!("{name}{i}"),
                        &format!("{name} says {i}"),
                    );
                }
            });
        }
    });
    for own in [&laptop, &desktop] {
        own.device.run("widgets", &["sync"]);
        let status = own.device.run("widgets", &["status"]);
        assert!(status.contains("8 passages"), "{status}");
        assert!(!status.contains("Trouble"), "{status}");
    }
    assert_eq!(relay.count("keys"), 1);
}

#[test]
fn unlinking_and_another_relay() {
    let relay = Relay::start();
    let laptop = Own::first(&relay);
    laptop.says("widgets", "c1", "The first apple");
    laptop.device.run("widgets", &["unlink"]);
    laptop.says("widgets", "c2", "The second pear");
    assert_eq!(relay.count("records"), 1);
    let status = laptop.device.run("widgets", &["status"]);
    assert!(!status.contains("In step"), "{status}");

    let second = Relay::start();
    let (ok, out) = laptop
        .device
        .run_and_type(&["link", &second.url], &second.invite());
    assert!(ok, "{out}");
    let desktop = laptop.next(&second);
    let out = desktop.finds("widgets", "apple");
    assert!(out.contains("first apple"), "{out}");
    let out = desktop.finds("widgets", "pear");
    assert!(out.contains("second pear"), "{out}");
    let _ = &laptop.engine;
}
