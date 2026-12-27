//! Lore's memory engine: the server, and the thin client that agents talk to.
mod client;
mod code;
mod harness;
mod install;
mod mcp;
mod paths;
mod project;
mod server;
mod sync;
mod text;
mod wire;

use anyhow::{Context, Result, bail};
use client::{Client, Login};
use code::Code;
use server::accounts::Accounts;
use std::io::{BufRead, IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};
use text::plural;
use wire::{Recall, Scope, Status, StatusRequest};

const HELP: &str = "\
Lore's memory engine: one memory for all your coding agents and devices.

On the server
  lore-engine serve                 Start it
  lore-engine account add <name>    Make an account and show its code, once
  lore-engine account list
  lore-engine account remove <name> [--yes]
                                    Delete an account and all its memory

On each device
  lore-engine login <address>       Sign in. Asks for the code
  lore-engine connect [--yes]       Send your sessions there, and add recall to
                                    Claude Code and Codex
  lore-engine disconnect            Take recall out of them again
  lore-engine sync [--all]          Send new session lines now, or all of them again
  lore-engine recall <words>        Search this project's earlier sessions
              [--all]               ... or every project's
  lore-engine read <number>         Read the conversation around a passage
  lore-engine status                What the server has
  lore-engine mcp                   What the agents start

The server reads LORE_LISTEN (127.0.0.1:7411) and LORE_DATA (~/.local/share/lore-server),
and where to embed text: see the README.";

/// How long to wait for an agent that is sending sessions on this device.
const SYNC_PATIENCE: Duration = Duration::from_secs(10);
const DEFAULT_LISTEN: &str = "127.0.0.1:7411";

fn main() -> ExitCode {
    // `lore-engine recall x | head` should end quietly and not with a panic.
    #[cfg(unix)]
    reset_sigpipe();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(why) => {
            eprintln!("lore-engine: {why:#}");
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
    let allowed: &[&str] = match words.as_slice() {
        ["connect"] | ["account", "remove", _] => &["--yes"],
        ["recall", ..] | ["sync"] => &["--all"],
        _ => &["--help", "--version"],
    };
    if flags.contains(&"--help") {
        println!("{HELP}");
        return Ok(());
    }
    if let Some(flag) = flags.iter().find(|f| !allowed.contains(f)) {
        bail!("unknown option {flag}. Run `lore-engine --help`");
    }
    let has = |flag| flags.contains(&flag);
    match words.as_slice() {
        [] if has("--version") => println!("lore-engine {}", env!("CARGO_PKG_VERSION")),
        [] | ["help"] => println!("{HELP}"),
        ["serve"] => {
            let listen = setting("LORE_LISTEN").unwrap_or_else(|| DEFAULT_LISTEN.into());
            let listen = listen
                .parse()
                .with_context(|| format!("LORE_LISTEN is not like {DEFAULT_LISTEN}"))?;
            server::serve(&server_data(), listen)?;
        }
        ["account", "add", name] => {
            let code = Accounts::open(&server_data())?.add(name)?;
            println!("{}", code.reveal());
            eprintln!(
                "\nThis is the code for {name}. Use it to sign in on each device, and keep a copy.\n\
                 It is shown only now. It opens the account's memory, and the server does not \
                 store it, so without it nobody can read that memory again."
            );
        }
        ["account", "list"] => {
            for (name, created) in Accounts::open(&server_data())?.list()? {
                println!("{}  {name}", text::date(created));
            }
        }
        ["account", "remove", name] => {
            println!("This deletes the account {name} and all its memory from this server.");
            if confirm("Go ahead?", false, has("--yes"))? {
                Accounts::open(&server_data())?.remove(name)?;
                println!("Deleted.");
            } else {
                println!("Nothing was changed.");
            }
        }
        ["login", url] => login(url)?,
        ["connect"] => connect(has("--yes"))?,
        ["disconnect"] => disconnect()?,
        ["sync"] => {
            let device = Device::load()?;
            if has("--all") {
                sync::forget(&device.status()?.account)?;
            }
            device.sync()?;
        }
        ["recall", query @ ..] if !query.is_empty() => {
            let device = Device::load()?;
            device.sync()?;
            let recall = Recall {
                query: query.join(" "),
                scope: if has("--all") {
                    Scope::All
                } else {
                    Scope::Project
                },
                project: device.project.key.clone(),
                root: device.project.root.clone(),
                session: None,
                folder: None,
                limit: 8,
            };
            println!("{}", device.client.recall(&recall)?);
        }
        ["read", id] => match id.trim_matches(['[', ']']).parse() {
            Ok(id) => println!("{}", Client::new(&Login::load()?)?.read(id)?),
            Err(_) => bail!("`{id}` is not the number of a passage"),
        },
        ["status"] => {
            let device = Device::load()?;
            device.sync()?;
            show(&device, &device.status()?);
        }
        ["mcp"] => mcp::serve()?,
        [mcp::LAST_SYNC] => {
            std::thread::sleep(Duration::from_secs(1));
            Device::load()?.sync()?;
        }
        _ => bail!("cannot do that. Run `lore-engine --help`"),
    }
    Ok(())
}

fn setting(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn server_data() -> PathBuf {
    setting("LORE_DATA").map_or_else(
        || {
            setting("XDG_DATA_HOME")
                .map_or_else(|| paths::home().join(".local/share"), PathBuf::from)
                .join("lore-server")
        },
        PathBuf::from,
    )
}

/// This device, signed in, and the project it is in right now.
struct Device {
    login: Login,
    client: Client,
    project: project::Project,
}

impl Device {
    fn load() -> Result<Device> {
        Device::with(Login::load()?)
    }

    fn with(login: Login) -> Result<Device> {
        Ok(Device {
            client: Client::new(&login)?,
            project: project::resolve(&std::env::current_dir()?).on(&login.device),
            login,
        })
    }

    fn status(&self) -> Result<Status> {
        let ask = StatusRequest {
            project: self.project.key.clone(),
            root: self.project.root.clone(),
            session: None,
        };
        self.client.status(&ask, Duration::from_secs(20))
    }

    fn sync(&self) -> Result<()> {
        let account = self.status()?.account;
        let show = std::io::stderr().is_terminal();
        let mut shown = false;
        let wait = Instant::now() + SYNC_PATIENCE;
        let sent = sync::run(
            &self.client,
            &self.login,
            &account,
            Some(wait),
            None,
            |done, all| {
                if show && (done == all || done % 10 == 0) {
                    shown = true;
                    eprint!("\rSending {done} of {all} session files");
                }
            },
        );
        if shown {
            eprintln!();
        }
        match sent? {
            None => eprintln!("An agent on this device is sending sessions right now."),
            Some(out) if out.failed > 0 => {
                eprintln!("{} could not be read.", plural(out.failed, "session file"));
            }
            Some(_) => {}
        }
        Ok(())
    }
}

fn show(device: &Device, status: &Status) {
    println!("Server: {}", device.login.url);
    println!(
        "{} from {}, {}",
        plural(status.sessions, "session"),
        plural(status.projects, "project"),
        plural(status.passages, "passage"),
    );
    match &status.embeddings {
        None => println!("Recall matches words only, because the server has no embedder."),
        Some(model) => println!(
            "Found by meaning too: {}, {} waiting ({model})",
            plural(status.embedded, "passage"),
            status.waiting
        ),
    }
    println!(
        "This project ({}): {}",
        device.project.key,
        plural(status.here, "session")
    );
    for (at, title) in &status.latest {
        println!("  {}  {}", text::date(*at), text::one_line(title, 80));
    }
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

fn login(url: &str) -> Result<()> {
    // Asked for and not an argument, so it stays out of the shell's history.
    if std::io::stdin().is_terminal() {
        print!("Code: ");
        std::io::stdout().flush()?;
    }
    let mut code = String::new();
    std::io::stdin().lock().read_line(&mut code)?;
    let login = Login::new(url, &Code::parse(&code)?)?;
    if login.is_open_to_listeners() {
        eprintln!(
            "Careful: with http:// anyone on the way can read your code and your sessions. Use \
             https:// unless this network is yours, such as a VPN."
        );
    }
    let device = Device::with(login)?;
    let status = device.status()?;
    device.login.save()?;
    println!("Signed in as {}. The server has:", device.login.device);
    show(&device, &status);
    println!("\nNext: `lore-engine connect`");
    Ok(())
}

fn connect(yes: bool) -> Result<()> {
    let device = Device::load()?;
    let agents = install::agents();
    println!("This will:");
    println!(
        "  - send what you and your agents said in Claude Code, Codex and Meh sessions on this\n    \
         device to {}, now and from here on.\n    \
         That includes any secrets in them, and shortened tool output",
        device.login.url
    );
    let status = device.status()?;
    if let Some(model) = &status.embeddings {
        println!("  - let that server send the talk in them on to be embedded ({model})");
    }
    for agent in &agents {
        println!("  - add a recall plugin to {}", agent.harness.name());
    }
    if agents.iter().any(|a| a.harness == harness::Harness::Claude) {
        println!("  - let Claude Code use recall without asking, in ~/.claude/settings.json");
    }
    println!(
        "\n`lore-engine disconnect` takes the plugin out. The sending then stops once the agents that \
         are open now are closed.\n"
    );
    if !confirm("Go ahead?", true, yes)? {
        println!("Nothing was changed.");
        return Ok(());
    }
    install::write_files()?;
    let mut failed = false;
    for agent in &agents {
        match install::install(agent) {
            Ok(()) => println!("Added to {}.", agent.harness.name()),
            Err(why) => {
                failed = true;
                eprintln!("Could not add it to {}: {why:#}", agent.harness.name());
            }
        }
    }
    device.sync()?;
    println!();
    show(&device, &device.status()?);
    println!(
        "\nFor Meh and others, add this as a local MCP server:\n  {} mcp",
        install::program_path().display()
    );
    if failed {
        bail!("it was not added to every agent");
    }
    Ok(())
}

fn disconnect() -> Result<()> {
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
    install::remove_files()?;
    if failed {
        bail!("the steps above did not work, so an agent may still have the plugin");
    }
    println!(
        "What was sent stays on the server. Your sign-in stays in {}.",
        paths::data_dir().display()
    );
    Ok(())
}
