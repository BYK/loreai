//! Runs the real program: a server, and devices whose session files are laid out as
//! the agents leave them. Only the embedder is a stand-in.
mod relay;

use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PROGRAM: &str = env!("CARGO_BIN_EXE_lore-engine");

// --- A stand-in for the embedder -------------------------------------------

/// Texts about the same thing get the same direction.
const TOPICS: [&[&str]; 4] = [
    &["postgres", "database", "sql"],
    &["deploy", "ship", "release"],
    &["colour", "turquoise", "paint"],
    &["login", "password", "auth"],
];

#[derive(Default)]
struct Seen {
    /// Status codes to answer with first, before working normally.
    fail_with: Vec<u16>,
    /// Texts with this word are refused.
    poison: Option<&'static str>,
    requests: Vec<Value>,
    keys: Vec<String>,
}

struct Embedder {
    url: String,
    seen: Arc<Mutex<Seen>>,
}

impl Embedder {
    fn start() -> Embedder {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Seen::default()));
        let shared = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let seen = shared.clone();
                std::thread::spawn(move || answer(stream, &seen));
            }
        });
        Embedder { url, seen }
    }

    fn texts(&self) -> Vec<String> {
        let seen = self.seen.lock().unwrap();
        let inputs = seen
            .requests
            .iter()
            .flat_map(|r| r["input"].as_array().unwrap());
        inputs.map(|t| t.as_str().unwrap().to_string()).collect()
    }
}

fn answer(stream: TcpStream, seen: &Mutex<Seen>) {
    let mut from = BufReader::new(stream.try_clone().unwrap());
    let mut to = stream;
    loop {
        let mut headers = HashMap::new();
        let mut line = String::new();
        if from.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        loop {
            line.clear();
            from.read_line(&mut line).unwrap();
            let Some((name, value)) = line.trim().split_once(": ") else {
                break;
            };
            headers.insert(name.to_lowercase(), value.to_string());
        }
        let mut body = vec![0; headers["content-length"].parse().unwrap()];
        from.read_exact(&mut body).unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        let texts: Vec<String> = body["input"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t.as_str().unwrap().to_lowercase())
            .collect();
        let numbers = body["output_dimension"].as_u64().unwrap_or(256) as usize;
        let status = {
            let mut seen = seen.lock().unwrap();
            seen.keys
                .push(headers.get("authorization").cloned().unwrap_or_default());
            seen.requests.push(body);
            let poisoned = |p: &str| texts.iter().any(|t| t.contains(p));
            if !seen.fail_with.is_empty() {
                seen.fail_with.remove(0)
            } else if seen.poison.is_some_and(poisoned) {
                400
            } else {
                200
            }
        };
        let data: Vec<Value> = texts
            .iter()
            .enumerate()
            .rev() // Providers may answer in any order.
            .map(|(i, text)| json!({"index": i, "embedding": direction(text, numbers)}))
            .collect();
        let reply = json!({"data": data, "error": texts}).to_string();
        let length = reply.len();
        write!(to, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {length}\r\n\r\n{reply}")
            .unwrap();
    }
}

fn direction(text: &str, numbers: usize) -> Vec<i32> {
    let mut out: Vec<i32> = (0..numbers as i32)
        .map(|i| (i * 7 + text.len() as i32) % 11 - 5)
        .collect();
    for (topic, words) in TOPICS.iter().enumerate() {
        if words.iter().any(|w| text.contains(w)) {
            for (i, n) in out.iter_mut().enumerate() {
                *n += if (i * (topic + 3) * 31 / 7) % 2 == 0 {
                    60
                } else {
                    -60
                };
            }
        }
    }
    out
}

// --- The server and the devices --------------------------------------------

struct Server {
    child: Child,
    url: String,
    data: tempfile::TempDir,
    settings: Vec<(String, String)>,
}

/// Starts something that listens, and returns its address once it does.
fn launch(mut command: Command) -> (Child, String) {
    let mut child = command.stdout(Stdio::piped()).spawn().unwrap();
    let mut line = String::new();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    out.read_line(&mut line).unwrap();
    let url = line.split_whitespace().last().unwrap().to_string();
    assert!(url.starts_with("http://"), "{line}");
    std::thread::spawn(move || std::io::copy(&mut out, &mut std::io::sink()));
    (child, url)
}

impl Server {
    fn start(settings: &[(&str, &str)]) -> Server {
        let settings: Vec<_> = settings
            .iter()
            .map(|(n, v)| (n.to_string(), v.to_string()))
            .collect();
        let data = tempfile::tempdir().unwrap();
        let (child, url) = Server::launch(data.path(), &settings, "127.0.0.1:0");
        Server {
            child,
            url,
            data,
            settings,
        }
    }

    fn with_voyage(embedder: &Embedder) -> Server {
        Server::start(&[
            ("VOYAGE_API_KEY", "pa-test"),
            ("LORE_EMBED_URL", &embedder.url),
        ])
    }

    fn launch(data: &Path, settings: &[(String, String)], listen: &str) -> (Child, String) {
        let mut command = Command::new(PROGRAM);
        command
            .arg("serve")
            .env_clear()
            .env("LORE_DATA", data)
            .env("LORE_LISTEN", listen)
            .envs(settings.iter().cloned());
        launch(command)
    }

    /// Stops it like a crash would, and starts it at the same address.
    fn restart(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
        let listen = self.url.strip_prefix("http://").unwrap();
        (self.child, _) = Server::launch(self.data.path(), &self.settings, listen);
    }

    fn admin(&self, args: &[&str]) -> String {
        let mut command = Command::new(PROGRAM);
        command
            .args(args)
            .env_clear()
            .env("LORE_DATA", self.data.path());
        let out = command.output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    fn account(&self, name: &str) -> String {
        self.admin(&["account", "add", name]).trim().to_string()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Device {
    dir: tempfile::TempDir,
}

impl Device {
    fn new(server: &Server, code: &str) -> Device {
        let device = Device {
            dir: tempfile::tempdir().unwrap(),
        };
        for project in ["widgets", "gadgets"] {
            let git = device.path(project).join(".git");
            fs::create_dir_all(&git).unwrap();
            let config =
                format!("[remote \"origin\"]\n\turl = git@github.com:acme/{project}.git\n");
            fs::write(git.join("config"), config).unwrap();
        }
        fs::create_dir_all(device.path("notes")).unwrap();
        let (ok, out) = device.login(server, code);
        assert!(ok, "{out}");
        device
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn command(&self, folder: &str) -> Command {
        let mut command = Command::new(PROGRAM);
        command
            .env_clear()
            .env("HOME", self.dir.path())
            .env("PATH", "/usr/bin:/bin")
            .current_dir(self.path(folder));
        command
    }

    fn login(&self, server: &Server, code: &str) -> (bool, String) {
        self.run_and_type(&["login", &server.url], code)
    }

    fn run_and_type(&self, args: &[&str], line: &str) -> (bool, String) {
        let mut child = self
            .command("widgets")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // It may end without reading it.
        let _ = writeln!(child.stdin.take().unwrap(), "{line}");
        let out = child.wait_with_output().unwrap();
        let text = [out.stdout, out.stderr].concat();
        (out.status.success(), String::from_utf8(text).unwrap())
    }

    fn try_run(&self, folder: &str, args: &[&str]) -> (bool, String) {
        let out = self.command(folder).args(args).output().unwrap();
        let text = [out.stdout, out.stderr].concat();
        (out.status.success(), String::from_utf8(text).unwrap())
    }

    fn run(&self, folder: &str, args: &[&str]) -> String {
        let (ok, text) = self.try_run(folder, args);
        assert!(ok, "{text}");
        text
    }

    fn claude_file(&self, id: &str) -> PathBuf {
        self.path(&format!(".claude/projects/-x/{id}.jsonl"))
    }

    fn claude(&self, folder: &str, id: &str, turns: &[(&str, &str)]) {
        append(
            &self.claude_file(id),
            &claude_lines(&self.path(folder), id, turns),
        );
    }

    /// Waits until every passage that should have a vector has one.
    fn wait_for_vectors(&self, count: usize) {
        let until = Instant::now() + Duration::from_secs(20);
        loop {
            let status = self.run("widgets", &["status"]);
            if status.contains(&format!("{count} passage")) && status.contains(", 0 waiting") {
                return;
            }
            assert!(Instant::now() < until, "still waiting: {status}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

fn append(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut options = fs::OpenOptions::new();
    let mut file = options.create(true).append(true).open(path).unwrap();
    file.write_all(text.as_bytes()).unwrap();
}

fn claude_lines(cwd: &Path, id: &str, turns: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (i, (role, text)) in turns.iter().enumerate() {
        let line = json!({
            "type": role, "sessionId": id, "cwd": cwd,
            "timestamp": format!("2026-12-20T10:{:02}:00.000Z", i),
            "message": {"role": role, "content": [{"type": "text", "text": text}]},
        });
        out += &format!("{line}\n");
    }
    out
}

fn codex_lines(cwd: &Path, id: &str, text: &str) -> String {
    let at = "2026-12-21T10:00:00.000Z";
    let meta = json!({"timestamp": at, "type": "session_meta", "payload": {
        "id": id, "cwd": cwd, "source": "cli",
        "git": {"repository_url": "https://github.com/acme/widgets.git"}}});
    let said = json!({"timestamp": at, "type": "response_item", "payload": {
        "type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}});
    format!("{meta}\n{said}\n")
}

// --- What it has to do -----------------------------------------------------

#[test]
fn one_memory_on_two_devices_and_in_every_agent() {
    let server = Server::start(&[]);
    let code = server.account("ada");
    let (laptop, desktop) = (Device::new(&server, &code), Device::new(&server, &code));
    laptop.claude(
        "widgets",
        "c1",
        &[
            ("user", "Which database should we use?"),
            ("assistant", "Postgres, since we need row level security."),
        ],
    );
    laptop.claude(
        "gadgets",
        "c2",
        &[("user", "Gadgets use Postgres on port 6000")],
    );
    laptop.run("widgets", &["sync"]);
    append(
        &desktop.path(".codex/sessions/2026/12/21/rollout-x1.jsonl"),
        &codex_lines(
            &desktop.path("widgets"),
            "x1",
            "Postgres pool must stay at 20",
        ),
    );
    append(
        &desktop.path(".meh/accounts/claude/projects/-x/m1.jsonl"),
        &claude_lines(
            &desktop.path("widgets"),
            "m1",
            &[("user", "Postgres upgrades on Fridays")],
        ),
    );

    // The same repository in another folder on another device is one project.
    let out = desktop.run("widgets", &["recall", "postgres"]);
    assert!(out.contains("row level security"), "{out}");
    assert!(
        out.contains("Which database"),
        "the question comes too: {out}"
    );
    assert!(out.contains("pool must stay at 20"), "{out}");
    assert!(out.contains("upgrades on Fridays"), "{out}");
    assert!(!out.contains("port 6000"), "another project's: {out}");
    let out = laptop.run("widgets", &["recall", "pool"]);
    assert!(out.contains("must stay at 20"), "and the other way: {out}");

    // Question and answer both match here, and are one result.
    let out = desktop.run("widgets", &["recall", "which", "database", "security"]);
    assert_eq!(out.matches("row level security").count(), 1, "{out}");

    let out = desktop.run("widgets", &["recall", "port", "6000"]);
    assert!(out.contains("Other projects have matches"), "{out}");
    let out = desktop.run("widgets", &["recall", "--all", "port", "6000"]);
    assert!(out.contains("github.com/acme/gadgets"), "{out}");

    let number = out.split(['[', ']']).nth(1).unwrap();
    let out = desktop.run("widgets", &["read", number]);
    assert!(out.contains("Gadgets use Postgres on port 6000"), "{out}");
}

#[test]
fn accounts_never_see_each_other() {
    let server = Server::start(&[]);
    let (ada, bob) = (server.account("ada"), server.account("bob"));
    let (hers, his) = (Device::new(&server, &ada), Device::new(&server, &bob));
    hers.claude("widgets", "c1", &[("user", "The vault code is marmalade")]);
    hers.run("widgets", &["sync"]);
    his.claude("widgets", "c9", &[("user", "Something else entirely")]);
    let out = his.run("widgets", &["recall", "--all", "marmalade"]);
    assert!(out.contains("nothing in any session"), "{out}");
    for id in 1..4 {
        let out = his.run("widgets", &["read", &id.to_string()]);
        assert!(!out.contains("marmalade"), "{out}");
    }

    // Her token with his key: known, but nothing opens.
    let post = |token: &str, key: &str| -> u16 {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .build()
            .into();
        let mut request = agent.post(format!("{}/v1/read", server.url));
        if !token.is_empty() {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        request
            .header("x-lore-key", key)
            .send_json(json!({"id": 1}))
            .unwrap()
            .status()
            .as_u16()
    };
    let (token, key) = (derive(&ada, "lore token"), derive(&ada, "lore store key"));
    assert_eq!(post(&token, &key), 200);
    assert_eq!(post(&token, &derive(&bob, "lore store key")), 403);
    assert_eq!(post(&token, ""), 403);
    assert_eq!(post(&key, &key), 401);
    assert_eq!(post("", &key), 401);

    // Once removed, neither the sign-in nor the data is left.
    server.admin(&["account", "remove", "ada", "--yes"]);
    assert_eq!(post(&token, &key), 401);
    let stores = fs::read_dir(server.data.path().join("stores")).unwrap();
    assert_eq!(stores.count(), 1);
    // The name is free again, and an old device starts over with the new account.
    let again = server.account("ada");
    let (ok, out) = hers.login(&server, &again);
    assert!(ok, "{out}");
    let out = hers.run("widgets", &["recall", "marmalade"]);
    assert!(
        out.contains("vault code"),
        "everything was sent again: {out}"
    );
}

/// What the client does with a code, written out a second time.
fn derive(code: &str, purpose: &str) -> String {
    use sha2::{Digest, Sha256};
    let code = code.strip_prefix("lore_").unwrap();
    let bytes: Vec<u8> = (0..code.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&code[i..i + 2], 16).unwrap())
        .collect();
    let hash = Sha256::digest([purpose.as_bytes(), &[0], &bytes].concat());
    hash.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn the_servers_disk_and_log_hold_nothing_readable() {
    let embedder = Embedder::start();
    let server = Server::with_voyage(&embedder);
    let code = server.account("ada");
    let device = Device::new(&server, &code);
    device.claude(
        "widgets",
        "c1",
        &[("user", "We always paint the lighthouse turquoise")],
    );
    device.run("widgets", &["sync"]);
    device.wait_for_vectors(1);
    let key = derive(&code, "lore store key");
    let token = derive(&code, "lore token");
    let mut folders = vec![server.data.path().to_path_buf()];
    let mut files = 0;
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
                continue;
            }
            files += 1;
            let bytes = fs::read(&path).unwrap();
            for secret in ["turquoise", "lighthouse", "acme", &code[5..], &key, &token] {
                let found = bytes.windows(secret.len()).any(|w| w == secret.as_bytes());
                assert!(!found, "{secret} is in {}", path.display());
            }
        }
    }
    assert!(files >= 4, "looked at {files} files");
}

#[test]
fn recall_finds_what_was_said_in_other_words() {
    let embedder = Embedder::start();
    let server = Server::with_voyage(&embedder);
    let device = Device::new(&server, &server.account("ada"));
    device.claude(
        "widgets",
        "c1",
        &[
            ("user", "We picked postgres because of row level security"),
            ("user", "ok"),
            (
                "assistant",
                "Releases happen on Tuesday, never before a holiday",
            ),
        ],
    );
    device.claude(
        "gadgets",
        "c2",
        &[("user", "Gadgets keep their sql in one file")],
    );
    device.run("widgets", &["sync"]);
    device.wait_for_vectors(3);
    let out = device.run("widgets", &["recall", "database", "choice"]);
    let first = out
        .find("picked postgres")
        .unwrap_or_else(|| panic!("{out}"));
    assert!(
        out.find("Releases").is_none_or(|other| first < other),
        "{out}"
    );
    assert!(
        !out.contains("Gadgets"),
        "meaning stays inside the project too: {out}"
    );

    let seen = embedder.seen.lock().unwrap();
    assert!(seen.keys.iter().all(|k| k == "Bearer pa-test"));
    let (queries, documents): (Vec<_>, Vec<_>) = seen
        .requests
        .iter()
        .partition(|r| r["input_type"] == "query");
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0]["input"], json!(["database choice"]));
    for request in documents {
        assert_eq!(request["input_type"], "document");
        assert_eq!(request["model"], "voyage-4-lite");
        assert_eq!(request["output_dimension"], 1024);
        assert_eq!(request["output_dtype"], "int8");
    }
}

#[test]
fn a_failing_embedder_costs_neither_text_nor_recall() {
    let embedder = Embedder::start();
    embedder.seen.lock().unwrap().poison = Some("unspeakable");
    let server = Server::start(&[
        ("LORE_EMBED_PROVIDER", "openai"),
        ("LORE_EMBED_URL", &embedder.url),
        ("LORE_EMBED_MODEL", "voyage-4-nano"),
        ("LORE_EMBED_DOCUMENT_PREFIX", "doc: "),
        ("VOYAGE_API_KEY", "must not leave"),
    ]);
    let device = Device::new(&server, &server.account("ada"));
    device.claude(
        "widgets",
        "c1",
        &[
            ("user", "We picked postgres for its security"),
            ("user", "An unspeakable passage that is refused"),
            ("user", "Deploy only from the main branch"),
        ],
    );
    device.run("widgets", &["sync"]);
    // The refused one is given up, and the rest is not held up by it.
    device.wait_for_vectors(2);
    let out = device.run("widgets", &["recall", "unspeakable"]);
    assert!(
        out.contains("that is refused"),
        "its words still work: {out}"
    );
    assert!(
        embedder
            .seen
            .lock()
            .unwrap()
            .keys
            .iter()
            .all(String::is_empty)
    );
    assert!(
        embedder
            .texts()
            .iter()
            .any(|t| t == "doc: Deploy only from the main branch")
    );

    embedder.seen.lock().unwrap().fail_with = vec![500; 50];
    let out = device.run("widgets", &["recall", "postgres"]);
    assert!(out.contains("picked postgres"), "words are enough: {out}");
    let asked = embedder.texts().len();
    device.run("widgets", &["recall", "postgres"]);
    assert_eq!(
        embedder.texts().len(),
        asked,
        "it is left alone for a while"
    );
}

#[test]
fn a_setting_that_refuses_everything_gives_up_on_nothing() {
    let embedder = Embedder::start();
    embedder.seen.lock().unwrap().fail_with = vec![400; 1000];
    let server = Server::with_voyage(&embedder);
    let device = Device::new(&server, &server.account("ada"));
    device.claude(
        "widgets",
        "c1",
        &[
            ("user", "We picked postgres for its security"),
            ("user", "Deploy from main only"),
        ],
    );
    device.run("widgets", &["sync"]);
    let until = Instant::now() + Duration::from_secs(20);
    while embedder.texts().len() < 6 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    let out = device.run("widgets", &["status"]);
    assert!(out.contains("2 waiting"), "{out}");
}

#[test]
fn a_crash_loses_nothing_and_waiting_vectors_are_picked_up() {
    let embedder = Embedder::start();
    embedder.seen.lock().unwrap().fail_with = vec![503];
    let mut server = Server::with_voyage(&embedder);
    let device = Device::new(&server, &server.account("ada"));
    device.claude(
        "widgets",
        "c1",
        &[("user", "We picked postgres for its security")],
    );
    device.run("widgets", &["sync"]);
    // It fails once, and the server goes away while it waits to try again.
    while embedder.texts().is_empty() {
        std::thread::sleep(Duration::from_millis(5));
    }
    server.restart();
    // Nothing is embedded before a client brings the key.
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(embedder.texts().len(), 1);
    device.wait_for_vectors(1);
}

#[test]
fn session_files_that_grow_change_or_vanish() {
    let server = Server::start(&[]);
    let device = Device::new(&server, &server.account("ada"));
    device.claude("widgets", "c1", &[("user", "First we chose apples")]);
    device.run("widgets", &["sync"]);

    // A line that is still being written waits for its end.
    let line = claude_lines(
        &device.path("widgets"),
        "c1",
        &[("user", "Then we chose pears")],
    );
    let (start, end) = line.split_at(line.len() / 2);
    append(&device.claude_file("c1"), start);
    let out = device.run("widgets", &["recall", "pears"]);
    assert!(out.contains("nothing in"), "{out}");
    append(&device.claude_file("c1"), end);
    let out = device.run("widgets", &["recall", "pears"]);
    assert!(out.contains("chose pears"), "{out}");

    // Rewritten: what is gone from the file stays, and nothing doubles.
    let both = [
        ("user", "First we chose apples"),
        ("user", "Now it is plums"),
    ];
    fs::write(
        device.claude_file("c1"),
        claude_lines(&device.path("widgets"), "c1", &both),
    )
    .unwrap();
    let out = device.run("widgets", &["recall", "plums"]);
    assert!(out.contains("it is plums"), "{out}");
    let out = device.run("widgets", &["recall", "pears"]);
    assert!(out.contains("chose pears"), "{out}");
    let out = device.run("widgets", &["status"]);
    assert!(
        out.contains("1 session from 1 project, 3 passages"),
        "{out}"
    );

    // Deleted here, and still remembered.
    fs::remove_file(device.claude_file("c1")).unwrap();
    let out = device.run("widgets", &["recall", "apples"]);
    assert!(out.contains("chose apples"), "{out}");

    // Sending everything again changes nothing.
    device.claude("widgets", "c2", &[("user", "A second session")]);
    device.run("widgets", &["sync"]);
    let before = device.run("widgets", &["status"]);
    device.run("widgets", &["sync", "--all"]);
    assert_eq!(device.run("widgets", &["status"]), before);
}

#[test]
fn an_agent_with_an_earlier_sign_in_does_not_start_the_other_over() {
    let server = Server::start(&[]);
    let device = Device::new(&server, &server.account("old"));
    device.claude("widgets", "c1", &[("user", "Our mascot is a walrus")]);
    device.run("widgets", &["sync"]);
    let mut agent = Mcp::start(device.command("widgets"));
    agent.ask("initialize", json!({}));
    let notes = || {
        let folder = fs::read_dir(device.path(".local/share/lore-engine")).unwrap();
        let mut found: Vec<_> = folder
            .map(|f| f.unwrap())
            .filter(|f| f.file_name().to_string_lossy().starts_with("sent-"))
            .map(|f| (f.path(), fs::read_to_string(f.path()).unwrap()))
            .collect();
        found.sort();
        found
    };
    let before = notes();
    assert_eq!(before.len(), 1);
    let (ok, out) = device.login(&server, &server.account("new"));
    assert!(ok, "{out}");
    let out = device.run("widgets", &["recall", "walrus"]);
    assert!(out.contains("mascot is a walrus"), "{out}");
    let out = agent.call("recall", json!({"query": "walrus"}));
    assert!(out.contains("mascot is a walrus"), "{out}");
    let after = notes();
    assert_eq!(after.len(), 2);
    assert!(after.contains(&before[0]));
}

#[test]
fn a_big_session_goes_in_pieces() {
    let server = Server::start(&[]);
    let device = Device::new(&server, &server.account("ada"));
    let filler = "lorem ipsum dolor sit amet ".repeat(400);
    let texts: Vec<String> = (0..150).map(|i| format!("marker{i} {filler}")).collect();
    let turns: Vec<(&str, &str)> = texts.iter().map(|t| ("user", t.as_str())).collect();
    device.claude("widgets", "c1", &turns);
    device.run("widgets", &["sync"]);
    for marker in ["marker0", "marker77", "marker149"] {
        let out = device.run("widgets", &["recall", marker]);
        assert!(out.contains(marker), "{marker}: {out}");
    }
    let out = device.run("widgets", &["status"]);
    assert!(out.contains("1 session from"), "{out}");
}

#[test]
fn projects_without_a_repository_stay_on_their_device_unless_asked() {
    let server = Server::start(&[]);
    let code = server.account("ada");
    let (laptop, desktop) = (Device::new(&server, &code), Device::new(&server, &code));
    laptop.claude("notes", "c1", &[("user", "Remember the milk")]);
    let out = laptop.run("notes", &["recall", "milk"]);
    assert!(out.contains("Remember the milk"), "{out}");
    let out = desktop.run("notes", &["recall", "milk"]);
    assert!(out.contains("Other projects have matches"), "{out}");
}

struct Mcp {
    child: Child,
    to: Option<ChildStdin>,
    from: BufReader<ChildStdout>,
}

impl Mcp {
    fn start(mut command: Command) -> Self {
        let mut child = command
            .arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        Mcp {
            to: child.stdin.take(),
            from: BufReader::new(child.stdout.take().unwrap()),
            child,
        }
    }

    fn ask(&mut self, method: &str, params: Value) -> Value {
        let request = json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params});
        writeln!(self.to.as_mut().unwrap(), "{request}").unwrap();
        let mut line = String::new();
        self.from.read_line(&mut line).unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], 7);
        reply
    }

    fn call(&mut self, name: &str, arguments: Value) -> String {
        let reply = self.ask("tools/call", json!({"name": name, "arguments": arguments}));
        reply["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string()
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn agents_get_recall_at_once_and_their_session_is_sent_when_they_close() {
    let server = Server::start(&[]);
    let code = server.account("ada");
    let device = Device::new(&server, &code);
    device.claude("widgets", "old", &[("user", "Our mascot is a walrus")]);
    device.claude("widgets", "now", &[("user", "What was the walrus again?")]);
    let mut command = device.command("widgets");
    command.env("CLAUDE_CODE_SESSION_ID", "now");
    let mut mcp = Mcp::start(command);
    let hello = mcp.ask("initialize", json!({"protocolVersion": "2025-06-18"}));
    assert_eq!(hello["result"]["protocolVersion"], "2025-06-18");
    let about = hello["result"]["instructions"].as_str().unwrap();
    assert!(
        about[..100].contains("before you ask or"),
        "Roam cuts the rest: {about}"
    );
    let tools = mcp.ask("tools/list", json!({}));
    for tool in tools["result"]["tools"].as_array().unwrap() {
        for keyword in ["anyOf", "oneOf", "allOf", "enum", "not"] {
            let schema = &tool["inputSchema"];
            assert!(
                schema.get(keyword).is_none(),
                "OpenAI refuses {keyword} here"
            );
        }
    }
    let out = mcp.call("recall", json!({"query": "walrus"}));
    assert!(out.contains("mascot is a walrus"), "{out}");
    assert!(
        !out.contains("What was"),
        "the agent knows its own session: {out}"
    );
    let out = mcp.call("recall", json!({"query": "walrus", "scope": "session"}));
    assert!(out.contains("What was the walrus"), "{out}");
    assert!(mcp.call("recall", json!({})).starts_with("Recall failed"));

    // Said after the last recall, and sent when the agent goes away.
    append(
        &device.claude_file("now"),
        &claude_lines(
            &device.path("widgets"),
            "now",
            &[("assistant", "Its name is Wilma")],
        ),
    );
    // Claude Code interrupts its servers without waiting for them.
    let interrupt = |mcp: &Mcp| {
        let pid = mcp.child.id().to_string();
        assert!(
            Command::new("kill")
                .args(["-INT", &pid])
                .status()
                .unwrap()
                .success()
        );
    };
    interrupt(&mcp);
    assert!(mcp.child.wait().unwrap().success());
    std::thread::sleep(Duration::from_secs(3));
    fs::remove_file(device.claude_file("now")).unwrap();
    let out = device.run("widgets", &["recall", "wilma"]);
    assert!(out.contains("Its name is Wilma"), "{out}");
}

#[test]
fn an_agent_still_starts_when_the_server_is_away() {
    let mut server = Server::start(&[]);
    let device = Device::new(&server, &server.account("ada"));
    server.child.kill().unwrap();
    server.child.wait().unwrap();
    let mut mcp = Mcp::start(device.command("widgets"));
    let started = Instant::now();
    mcp.ask("initialize", json!({}));
    assert!(started.elapsed() < Duration::from_secs(1));
    let out = mcp.call("recall", json!({"query": "walrus"}));
    assert!(
        out.starts_with("Recall failed: no answer from the Lore server"),
        "{out}"
    );
}

#[test]
fn a_wrong_code_is_not_saved() {
    let server = Server::start(&[]);
    let device = Device::new(&server, &server.account("ada"));
    let before = fs::read_to_string(device.path(".local/share/lore-engine/login.json")).unwrap();
    for code in ["lore_123", &format!("lore_{}", "ab".repeat(32))] {
        let (ok, out) = device.login(&server, code);
        assert!(!ok, "{out}");
    }
    let after = fs::read_to_string(device.path(".local/share/lore-engine/login.json")).unwrap();
    assert_eq!(before, after);
}
