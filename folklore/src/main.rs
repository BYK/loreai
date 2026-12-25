//! Folklore: your coding agents remember their old sessions.
mod harness;
mod index;
mod install;
mod mcp;
mod paths;
mod project;
mod search;
mod store;
mod text;

use anyhow::{Result, bail};
use search::{Query, Scope, plural};
use std::io::{BufRead, IsTerminal, Write};
use std::process::ExitCode;
use std::time::{Duration, Instant};

const HELP: &str = "\
Folklore: your coding agents remember their old sessions.

  folklore install [--yes]     Add recall to Claude Code and Codex
  folklore recall <words>      Search this project's earlier sessions
           [--all]             ... or every project's
  folklore read <number>       Read the conversation around a passage
  folklore status              What is indexed, and where it is
  folklore uninstall [--yes]   Take it out again. Your history stays, unless you
           [--delete-history]  ... want that deleted too
  folklore mcp                 The MCP server that agents start

Everything stays on this computer. No account, key or model is used.";

fn main() -> ExitCode {
    // `folklore recall x | head` should end quietly and not with a panic.
    #[cfg(unix)]
    reset_sigpipe();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(why) => {
            eprintln!("folklore: {why:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(unix)]
fn reset_sigpipe() {
    unsafe extern "C" {
        fn signal(signum: i32, handler: usize) -> usize;
    }
    const SIGPIPE: i32 = 13;
    const SIG_DFL: usize = 0;
    // SAFETY: called once, before any other thread starts.
    unsafe {
        signal(SIGPIPE, SIG_DFL);
    }
}

fn run(args: &[String]) -> Result<()> {
    let (flags, words): (Vec<&str>, Vec<&str>) = args
        .iter()
        .map(String::as_str)
        .partition(|a| a.starts_with("--"));
    let allowed: &[&str] = match words.first() {
        Some(&"install") => &["--yes"],
        Some(&"uninstall") => &["--yes", "--delete-history"],
        Some(&"recall") => &["--all"],
        _ => &["--help", "--version"],
    };
    if flags.contains(&"--help") {
        println!("{HELP}");
        return Ok(());
    }
    if let Some(flag) = flags.iter().find(|f| !allowed.contains(f)) {
        bail!("unknown option {flag}. Run `folklore --help`");
    }
    let has = |flag| flags.contains(&flag);
    match words.as_slice() {
        [] if has("--version") => println!("folklore {}", env!("CARGO_PKG_VERSION")),
        [] | ["help"] => println!("{HELP}"),
        ["mcp"] => mcp::serve()?,
        ["install"] => install_all(has("--yes"))?,
        ["uninstall"] => uninstall_all(has("--yes"), has("--delete-history"))?,
        ["status"] => status()?,
        ["recall", query @ ..] if !query.is_empty() => {
            let scope = if has("--all") {
                Scope::All
            } else {
                Scope::Project
            };
            recall(&query.join(" "), scope)?;
        }
        ["read", id] => match id.trim_matches(['[', ']']).parse() {
            Ok(id) => println!("{}", search::read(&store::open()?, id)?),
            Err(_) => bail!("`{id}` is not the number of a passage"),
        },
        [other, ..] => bail!("cannot do `{other}` like that. Run `folklore --help`"),
    }
    Ok(())
}

/// How long the installer reads old sessions. It starts with the newest, and the
/// agents' own servers read the rest later.
const INSTALL_TIME: Duration = Duration::from_secs(45);

fn update_index(
    db: &mut rusqlite::Connection,
    deadline: Option<Instant>,
) -> Result<index::Outcome> {
    let show = std::io::stderr().is_terminal();
    let files = harness::session_files();
    let out = index::refresh(db, &files, deadline, |done, all| {
        if show && (done == all || done % 10 == 0) {
            eprint!("\rReading {done} of {all} session files");
        }
    })?;
    if show && out.changed + out.failed > 0 {
        eprintln!();
    }
    if out.failed > 0 {
        eprintln!("{} could not be read.", plural(out.failed, "session file"));
    }
    Ok(out)
}

fn recall(query: &str, scope: Scope) -> Result<()> {
    let mut db = store::open()?;
    update_index(&mut db, None)?;
    let project = project::resolve(&std::env::current_dir()?);
    let query = Query {
        text: query,
        scope,
        limit: 8,
        session: None,
        folder: None,
    };
    let hits = search::search(&db, &project, &query)?;
    println!("{}", search::render(&db, &project, &query, &hits)?);
    Ok(())
}

fn status() -> Result<()> {
    let mut db = store::open()?;
    update_index(&mut db, None)?;
    let (sessions, passages, projects) = store::totals(&db)?;
    println!(
        "{} from {}, {}",
        plural(sessions as usize, "session"),
        plural(projects as usize, "project"),
        plural(passages as usize, "passage"),
    );
    println!("Index: {}", store::path().display());
    let project = project::resolve(&std::env::current_dir()?);
    let here = store::project_stats(&db, &project.key, None)?;
    println!(
        "This project ({}): {}",
        project.key,
        plural(here.sessions as usize, "session")
    );
    Ok(())
}

/// Pressing Enter gives the usual answer.
fn confirm(question: &str, usual: bool, yes: bool) -> Result<bool> {
    if yes {
        return Ok(true);
    }
    if !std::io::stdin().is_terminal() {
        bail!("nobody is here to answer, so add --yes to agree");
    }
    print!("{question} {} ", if usual { "[Y/n]" } else { "[y/N]" });
    std::io::stdout().flush()?;
    let mut answer = String::new();
    // Nothing at all, as with Ctrl-D, is not a yes.
    if std::io::stdin().lock().read_line(&mut answer)? == 0 {
        println!();
        return Ok(false);
    }
    Ok(match answer.trim().to_lowercase().as_str() {
        "" => usual,
        answer => matches!(answer, "y" | "yes"),
    })
}

fn install_all(yes: bool) -> Result<()> {
    let agents = install::agents();
    if agents.is_empty() {
        bail!("found neither Claude Code nor Codex. Install one of them first");
    }
    println!("Folklore will:");
    for agent in &agents {
        println!("  - add a recall plugin to {}", agent.harness.name());
    }
    if agents.iter().any(|a| a.harness == harness::Harness::Claude) {
        println!("  - let Claude Code use recall without asking, in ~/.claude/settings.json");
    }
    println!(
        "  - keep a searchable copy of your sessions in {}\n\
         Nothing leaves this computer, and `folklore uninstall` takes it out again.\n",
        paths::data_dir().display()
    );
    if !confirm("Go ahead?", true, yes)? {
        println!("Nothing was changed.");
        return Ok(());
    }
    install::write_files()?;
    let mut added = 0;
    for agent in &agents {
        match install::install(agent) {
            Ok(()) => {
                added += 1;
                println!("Added to {}.", agent.harness.name());
            }
            Err(why) => eprintln!("Could not add it to {}: {why:#}", agent.harness.name()),
        }
    }
    if added == 0 {
        bail!("it was not added to any agent");
    }
    let mut db = store::open()?;
    let left = update_index(&mut db, Some(Instant::now() + INSTALL_TIME))?.left;
    let (sessions, _, projects) = store::totals(&db)?;
    println!(
        "Indexed {} from {}.",
        plural(sessions as usize, "session"),
        plural(projects as usize, "project")
    );
    if left > 0 {
        println!(
            "{} left. They are read while you use your agents, or now with `folklore status`.",
            plural(left, "older session file")
        );
    }
    let project = project::resolve(&std::env::current_dir()?);
    let here = store::project_stats(&db, &project.key, None)?;
    if !here.latest.is_empty() {
        println!("\nFrom this project, your agents now remember:");
        for (at, title) in &here.latest {
            println!("  {}  {title}", text::date(*at));
        }
    }
    println!(
        "\nStart `claude` or `codex` as always, and ask about something from an earlier session."
    );
    Ok(())
}

fn uninstall_all(yes: bool, mut delete_history: bool) -> Result<()> {
    println!("This takes recall out of your agents. Their own session files are not touched.\n");
    if !confirm("Go ahead?", true, yes)? {
        println!("Nothing was changed.");
        return Ok(());
    }
    if !yes && !delete_history {
        println!(
            "Your history can have sessions that your agents have deleted since, and then it is \
             the only copy."
        );
        delete_history = confirm("Delete it too?", false, false)?;
    }
    let mut failed = false;
    for agent in install::agents() {
        match install::uninstall(&agent) {
            Ok(()) => println!("Taken out of {}.", agent.harness.name()),
            Err(why) => {
                failed = true;
                eprintln!("{}: {why:#}", agent.harness.name());
            }
        }
    }
    install::remove_files(delete_history)?;
    if !delete_history && store::path().exists() {
        println!(
            "Your history is still in {}. `folklore install` picks it up again.",
            store::path().display()
        );
    }
    if failed {
        bail!("the steps above did not work, so an agent may still have the plugin");
    }
    println!("Done.");
    Ok(())
}
