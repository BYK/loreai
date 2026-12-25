//! Runs the real program against session files laid out as the agents leave them.
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

struct Home {
    dir: tempfile::TempDir,
}

impl Home {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        for project in ["widgets", "gadgets"] {
            let git = dir.path().join(project).join(".git");
            fs::create_dir_all(&git).unwrap();
            let config =
                format!("[remote \"origin\"]\n\turl = git@github.com:acme/{project}.git\n");
            fs::write(git.join("config"), config).unwrap();
        }
        Home { dir }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn command(&self, project: &str) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_folklore"));
        command
            .env_clear()
            .env("HOME", self.dir.path())
            .current_dir(self.path(project));
        command
    }

    fn run(&self, project: &str, args: &[&str]) -> String {
        let out = self.command(project).args(args).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    fn claude_file(&self, id: &str) -> PathBuf {
        self.path(&format!(".claude/projects/-x/{id}.jsonl"))
    }

    fn claude(&self, project: &str, id: &str, turns: &[(&str, &str)]) {
        append(
            &self.claude_file(id),
            &claude_lines(&self.path(project), id, turns),
        );
    }
}

fn append(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut options = fs::OpenOptions::new();
    let mut file = options.create(true).append(true).open(path).unwrap();
    file.write_all(text.as_bytes()).unwrap();
}

fn claude_lines(cwd: &Path, id: &str, turns: &[(&str, &str)]) -> String {
    turns
        .iter()
        .map(|(role, text)| {
            let line = json!({
                "type": role, "sessionId": id, "cwd": cwd, "timestamp": "2026-12-20T10:00:00.000Z",
                "message": {"role": role, "content": [{"type": "text", "text": text}]},
            });
            format!("{line}\n")
        })
        .collect()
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

struct Mcp {
    child: Child,
    to: ChildStdin,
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
            to: child.stdin.take().unwrap(),
            from: BufReader::new(child.stdout.take().unwrap()),
            child,
        }
    }

    fn ask(&mut self, method: &str, params: Value) -> Value {
        let request = json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params});
        writeln!(self.to, "{request}").unwrap();
        let mut line = String::new();
        self.from.read_line(&mut line).unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], 7);
        reply
    }

    fn recall(&mut self, arguments: Value) -> String {
        let reply = self.ask(
            "tools/call",
            json!({"name": "recall", "arguments": arguments}),
        );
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
fn finds_an_answer_from_either_agent_and_keeps_projects_apart() {
    let home = Home::new();
    home.claude(
        "widgets",
        "c1",
        &[
            ("user", "Which database should we use?"),
            ("assistant", "Postgres, since we need row level security."),
        ],
    );
    let codex = codex_lines(&home.path("widgets"), "x1", "Postgres pool must stay at 20");
    append(
        &home.path(".codex/sessions/2026/12/21/rollout-x1.jsonl"),
        &codex,
    );
    home.claude(
        "gadgets",
        "c2",
        &[("user", "Gadgets use Postgres on port 6000")],
    );

    let out = home.run("widgets", &["recall", "postgres"]);
    assert!(out.contains("row level security"), "{out}");
    assert!(
        out.contains("Which database"),
        "the question comes too: {out}"
    );
    assert!(out.contains("pool must stay at 20"), "{out}");
    assert!(!out.contains("port 6000"), "another project's: {out}");

    // Question and answer both match here, and are one result.
    let out = home.run("widgets", &["recall", "database", "postgres"]);
    assert_eq!(out.matches("row level security").count(), 1, "{out}");
    assert!(out.contains("2 passages from 2 sessions"), "{out}");

    let out = home.run("widgets", &["recall", "port", "6000"]);
    assert!(out.contains("Other projects have matches"), "{out}");
    let out = home.run("widgets", &["recall", "--all", "postgres"]);
    assert!(
        out.contains("port 6000") && out.contains("github.com/acme/gadgets"),
        "{out}"
    );
}

#[test]
fn sessions_from_meh_are_found_too() {
    let home = Home::new();
    let lines = claude_lines(
        &home.path("widgets"),
        "m1",
        &[("user", "Ship on Fridays only")],
    );
    append(
        &home.path(".meh/accounts/claude/projects/-x/m1.jsonl"),
        &lines,
    );
    let lines = codex_lines(&home.path("widgets"), "m2", "Fridays need a rollback plan");
    append(
        &home.path(".meh/accounts/codex/sessions/2026/12/21/r.jsonl"),
        &lines,
    );
    let out = home.run("widgets", &["recall", "fridays"]);
    assert!(
        out.contains("Ship on") && out.contains("rollback plan"),
        "{out}"
    );
}

#[test]
fn a_meh_thread_finds_direct_sessions_but_not_itself() {
    let home = Home::new();
    home.claude("widgets", "direct", &[("user", "zeta was decided here")]);
    let tree = home.path(".meh/worktrees/widgets/t1");
    let git = home.path("widgets/.git/worktrees/t1");
    fs::create_dir_all(&tree).unwrap();
    fs::create_dir_all(&git).unwrap();
    fs::write(git.join("commondir"), "../..\n").unwrap();
    fs::write(tree.join(".git"), format!("gitdir: {}\n", git.display())).unwrap();
    append(
        &home.path(".meh/accounts/claude/projects/-x/m1.jsonl"),
        &claude_lines(&tree, "m1", &[("user", "zeta asked in Meh")]),
    );
    // Meh does not tell a connector which session it serves.
    let out =
        Mcp::start(home.command(".meh/worktrees/widgets/t1")).recall(json!({"query": "zeta"}));
    assert!(
        out.contains("decided here") && !out.contains("asked in Meh"),
        "{out}"
    );
    let out = home.run("widgets", &["recall", "zeta"]);
    assert!(out.contains("asked in Meh"), "{out}");
}

#[test]
fn follows_files_as_they_grow_and_when_they_are_rewritten() {
    let home = Home::new();
    let file = home.claude_file("c1");
    home.claude("widgets", "c1", &[("user", "alpha one")]);
    assert!(
        home.run("widgets", &["recall", "alpha"])
            .contains("alpha one")
    );

    // Half a line is left for later, and nothing is added twice.
    let next = claude_lines(&home.path("widgets"), "c1", &[("user", "alpha two")]);
    let (start, end) = next.split_at(40);
    append(&file, start);
    assert!(
        !home
            .run("widgets", &["recall", "alpha"])
            .contains("alpha two")
    );
    append(&file, end);
    let out = home.run("widgets", &["recall", "alpha"]);
    assert!(
        out.contains("alpha two") && out.contains("2 passages"),
        "{out}"
    );
    assert!(home.run("widgets", &["status"]).contains("2 passages"));

    // A rewritten file adds what is new, and what it dropped can still be found.
    let long = "beta ".repeat(200);
    let turns = [("user", long.as_str()), ("user", "alpha three")];
    fs::write(&file, claude_lines(&home.path("widgets"), "c1", &turns)).unwrap();
    let out = home.run("widgets", &["recall", "alpha"]);
    assert!(
        out.contains("alpha three") && out.contains("alpha one"),
        "{out}"
    );
    // The same text in the new copy is not a second passage.
    fs::write(
        &file,
        claude_lines(&home.path("widgets"), "c1", &turns[1..]),
    )
    .unwrap();
    let out = home.run("widgets", &["recall", "alpha", "three"]);
    assert_eq!(out.matches("User: alpha three").count(), 1, "{out}");

    // A deleted file stays in memory, since Claude Code deletes old sessions.
    fs::remove_file(&file).unwrap();
    assert!(
        home.run("widgets", &["recall", "alpha"])
            .contains("alpha three")
    );
}

#[test]
fn an_update_makes_the_index_again_without_the_session_files() {
    let home = Home::new();
    let file = home.claude_file("c1");
    home.claude("widgets", "c1", &[("user", "alpha one")]);
    home.run("widgets", &["status"]);
    home.claude("widgets", "c1", &[("user", "alpha two")]);
    home.run("widgets", &["status"]);
    let other = claude_lines(&home.path("widgets"), "c1", &[("user", "alpha three")]);
    fs::write(&file, &other).unwrap();
    home.claude("widgets", "c2", &[("user", "alpha four")]);
    home.run("widgets", &["status"]);

    // The next version finds an old index. One session file is gone and one has
    // grown.
    let db = rusqlite::Connection::open(home.path(".local/share/folklore/index.db")).unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    drop(db);
    fs::remove_file(&file).unwrap();
    home.claude("widgets", "c2", &[("user", "alpha five")]);

    for _ in 0..2 {
        let out = home.run("gadgets", &["recall", "--all", "alpha"]);
        for word in ["one", "two", "three", "four", "five"] {
            let line = format!("User: alpha {word}");
            assert_eq!(out.matches(&line).count(), 1, "{line} in {out}");
        }
        let out = home.run("gadgets", &["status"]);
        assert!(
            out.contains("2 sessions") && out.contains("5 passages"),
            "{out}"
        );
    }
}

#[test]
fn sessions_keep_their_project_when_its_folder_is_gone() {
    let home = Home::new();
    home.claude("widgets", "c1", &[("user", "theta")]);
    home.run("widgets", &["status"]);
    let db = rusqlite::Connection::open(home.path(".local/share/folklore/index.db")).unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    drop(db);
    fs::remove_dir_all(home.path("widgets")).unwrap();
    let out = home.run("gadgets", &["recall", "--all", "theta"]);
    assert!(out.contains("github.com/acme/widgets"), "{out}");
}

#[test]
fn uninstall_keeps_the_history_unless_told_otherwise() {
    let home = Home::new();
    home.claude("widgets", "c1", &[("user", "iota")]);
    home.run("widgets", &["status"]);
    fs::remove_file(home.claude_file("c1")).unwrap();
    let out = home.run("widgets", &["uninstall", "--yes"]);
    assert!(out.contains("Your history is still in"), "{out}");
    assert!(
        home.run("widgets", &["recall", "iota"])
            .contains("User: iota")
    );
    home.run("widgets", &["uninstall", "--yes", "--delete-history"]);
    assert!(!home.path(".local/share/folklore").exists());
}

#[test]
fn a_compressed_codex_file_is_the_same_session() {
    let home = Home::new();
    let file = home.path(".codex/sessions/2026/12/21/rollout-x1.jsonl");
    append(
        &file,
        &codex_lines(&home.path("widgets"), "x1", "gamma rays"),
    );
    home.run("widgets", &["status"]);
    let packed = ruzstd::encoding::compress_to_vec(
        fs::File::open(&file).unwrap(),
        ruzstd::encoding::CompressionLevel::Fastest,
    );
    fs::write(file.with_extension("jsonl.zst"), packed).unwrap();
    fs::remove_file(&file).unwrap();
    let out = home.run("widgets", &["status"]);
    assert!(out.contains("1 session from 1 project, 1 passage"), "{out}");

    // Also when it was never seen before it was compressed.
    fs::remove_dir_all(home.path(".local")).unwrap();
    assert!(
        home.run("widgets", &["recall", "gamma"])
            .contains("gamma rays")
    );
}

#[test]
fn many_agents_starting_at_once_index_each_line_once() {
    let home = Home::new();
    for i in 0..20 {
        home.claude(
            "widgets",
            &format!("c{i}"),
            &[("user", &format!("delta {i}"))],
        );
    }
    let mut servers: Vec<Mcp> = (0..6)
        .map(|_| Mcp::start(home.command("widgets")))
        .collect();
    for server in &mut servers {
        assert!(server.recall(json!({"query": "delta"})).contains("delta"));
    }
    drop(servers);
    let out = home.run("widgets", &["status"]);
    assert!(
        out.contains("20 sessions from 1 project, 20 passages"),
        "{out}"
    );
}

#[test]
fn speaks_mcp() {
    let home = Home::new();
    home.claude("widgets", "old", &[("user", "epsilon is the release name")]);
    home.claude("widgets", "now", &[("user", "what was epsilon again")]);
    home.run("widgets", &["status"]);
    let mut command = home.command("widgets");
    command.env("CLAUDE_CODE_SESSION_ID", "now");
    let mut mcp = Mcp::start(command);

    let probe = mcp.ask("server/discover", json!({}));
    assert_eq!(probe["error"]["code"], -32601);
    let hello = mcp.ask("initialize", json!({"protocolVersion": "2025-06-18"}));
    assert_eq!(hello["result"]["protocolVersion"], "2025-06-18");
    let words = hello["result"]["instructions"].as_str().unwrap();
    assert!(
        words.contains("1 earlier session.") && words.contains("epsilon is"),
        "{words}"
    );
    writeln!(
        mcp.to,
        r#"{{"jsonrpc":"2.0","method":"notifications/initialized"}}"#
    )
    .unwrap();
    let tools = mcp.ask("tools/list", json!({}));
    assert_eq!(tools["result"]["tools"][0]["name"], "recall");

    // The session that asks is left out, unless it asks for itself.
    let out = mcp.recall(json!({"query": "epsilon"}));
    assert!(
        out.contains("release name") && !out.contains("again"),
        "{out}"
    );
    let own = mcp.recall(json!({"query": "epsilon", "scope": "session"}));
    assert!(
        own.contains("again") && !own.contains("release name"),
        "{own}"
    );

    let id: i64 = out.split(['[', ']']).nth(1).unwrap().parse().unwrap();
    let read = mcp.ask(
        "tools/call",
        json!({"name": "recall_read", "arguments": {"id": id}}),
    );
    assert!(read.to_string().contains("release name"));
    let bad = mcp.ask("tools/call", json!({"name": "recall", "arguments": {}}));
    assert_eq!(bad["result"]["isError"], true);
    // Codex names the session in each call.
    let codex = mcp.ask(
        "tools/call",
        json!({"name": "recall", "arguments": {"query": "epsilon"}, "_meta": {"threadId": "old"}}),
    );
    assert!(!codex.to_string().contains("release name"));
}

#[cfg(unix)]
#[test]
fn only_the_user_can_read_the_index() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new();
    home.run("widgets", &["status"]);
    let mode = fs::metadata(home.path(".local/share/folklore")).unwrap();
    assert_eq!(mode.permissions().mode() & 0o777, 0o700);
}
