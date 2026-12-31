//! Lore's memory engine: the server, and the thin client that agents talk to.
mod client;
mod code;
mod crypto;
mod harness;
mod http;
mod install;
mod mcp;
mod paths;
mod project;
mod relay;
mod server;
mod sync;
mod text;
mod wire;

use anyhow::{Context, Result, bail};
use client::{Client, Login, is_open_to_listeners};
use server::accounts::Accounts;
use std::io::{BufRead, IsTerminal, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};
use text::plural;
use wire::{Link, PassRequest, Recall, Scope, Status, StatusRequest};

const HELP: &str = "\
Lore's memory engine: one memory for all your coding agents and devices.

On the server
  lore-engine serve                 Start it
  lore-engine account add <name>    Make an account and show its code, once
              [--code]              ... or for a code or pass that you have. Asks for it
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

With a server on each device
  lore-engine link <address>        Keep it in step with your other ones, through a
                                    relay that cannot read anything
  lore-engine unlink                Stop that
  lore-engine pass add <name> [--read-only]
                                    Make a pass, which signs a sandbox in to this
                                    project and to nothing else
  lore-engine pass list
  lore-engine pass remove <name>    Keep what is new from it
              [--unknown]           ... or from all that this engine does not know

The relay
  lore-engine relay serve           Start it
  lore-engine relay invite          Let one more account in

The server reads LORE_LISTEN (127.0.0.1:7411) and LORE_DATA (~/.local/share/lore-server),
and where to embed text: see the README. The relay reads LORE_RELAY_LISTEN (127.0.0.1:7412)
and LORE_RELAY_DATA (~/.local/share/lore-relay).";

/// How long to wait for an agent that is sending sessions on this device.
const SYNC_PATIENCE: Duration = Duration::from_secs(10);
const DEFAULT_LISTEN: &str = "127.0.0.1:7411";
const DEFAULT_RELAY_LISTEN: &str = "127.0.0.1:7412";
/// The last lines of a session should get out, but not keep a machine busy for ever.
const LAST_PATIENCE: Duration = Duration::from_secs(30 * 60);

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
        ["account", "add", _] => &["--code"],
        ["pass", "add", _] => &["--read-only"],
        ["pass", "remove"] => &["--unknown"],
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
            server::serve(&server_data(), listen("LORE_LISTEN", DEFAULT_LISTEN)?)?;
        }
        ["relay", "serve"] => {
            relay::serve(
                &relay_data(),
                listen("LORE_RELAY_LISTEN", DEFAULT_RELAY_LISTEN)?,
            )?;
        }
        ["relay", "invite"] => {
            println!("{}", relay::invite(&relay_data())?);
            eprintln!(
                "\nThis invite lets one account use the relay. `lore-engine link` asks for it."
            );
        }
        ["account", "add", name] if has("--code") => {
            let (code, _) = code::parse(&ask_for("Code or pass")?)?;
            Accounts::open(&server_data())?.add_with(name, &code)?;
            println!("Added {name}. Sign in with the same code or pass.");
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
            device.exchange(Instant::now() + LAST_PATIENCE)?;
        }
        ["link", address] => link(address)?,
        ["unlink"] => {
            Client::new(&Login::load()?)?.unlink()?;
            println!("This engine is on its own now. It keeps what it has, and so does the relay.");
        }
        ["pass", ask @ ..] => pass(ask, has("--read-only"), has("--unknown"))?,
        ["recall", query @ ..] if !query.is_empty() => {
            let device = Device::load()?;
            device.sync()?;
            device.exchange(Instant::now())?;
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
            device.exchange(Instant::now())?;
            show(&device, &device.status()?);
        }
        ["mcp"] => mcp::serve()?,
        [mcp::LAST_SYNC] => {
            std::thread::sleep(Duration::from_secs(1));
            let device = Device::load()?;
            device.sync()?;
            device.exchange(Instant::now() + LAST_PATIENCE)?;
        }
        _ => bail!("cannot do that. Run `lore-engine --help`"),
    }
    Ok(())
}

fn setting(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn listen(name: &str, usual: &str) -> Result<SocketAddr> {
    let listen = setting(name).unwrap_or_else(|| usual.into());
    listen
        .parse()
        .with_context(|| format!("{name} is not like {usual}"))
}

fn server_data() -> PathBuf {
    data_of("LORE_DATA", "lore-server")
}

fn relay_data() -> PathBuf {
    data_of("LORE_RELAY_DATA", "lore-relay")
}

fn data_of(name: &str, usual: &str) -> PathBuf {
    setting(name).map_or_else(
        || {
            setting("XDG_DATA_HOME")
                .map_or_else(|| paths::home().join(".local/share"), PathBuf::from)
                .join(usual)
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

    /// Lets the engine talk to its relay, and waits for that until `patience` ends.
    /// Trouble there takes nothing away from what is here.
    fn exchange(&self, patience: Instant) -> Result<()> {
        let show = std::io::stderr().is_terminal();
        let mut synced = self.client.exchange()?;
        while synced.running && Instant::now() < patience {
            if show {
                eprint!("\rSending and fetching memory. The first time takes longer.");
            }
            synced = self.client.exchange()?;
        }
        if synced.running {
            eprintln!("\nStill sending and fetching memory, so there may be more soon.");
        }
        Ok(())
    }

    fn link(
        &self,
        address: &str,
        pass: Option<wire::PassFor>,
        invite: Option<String>,
    ) -> Result<bool> {
        let (code, _) = self.login.secrets()?;
        let link = Link {
            address: address.to_string(),
            token: code.relay_token(),
            secret: code.identity(),
            pass,
        };
        self.client.link(link, invite)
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
    if let Some(link) = &status.link {
        let only = link.only.as_ref().map(|p| format!(" for {p} only"));
        println!(
            "In step with other engines{} through {}, {} to send",
            only.unwrap_or_default(),
            link.address,
            plural(link.unsent, "passage")
        );
        if let Some(trouble) = &link.trouble {
            println!("  Trouble: {trouble}");
        }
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

/// Asked for and not an argument, so it stays out of the shell's history.
fn ask_for(what: &str) -> Result<String> {
    if std::io::stdin().is_terminal() {
        print!("{what}: ");
        std::io::stdout().flush()?;
    }
    let mut answer = String::new();
    std::io::stdin().lock().read_line(&mut answer)?;
    Ok(answer.trim().to_string())
}

fn login(url: &str) -> Result<()> {
    let login = Login::new(url, &ask_for("Code or pass")?)?;
    if is_open_to_listeners(&login.url) {
        eprintln!(
            "Careful: with http:// anyone on the way can read your code and your sessions. Use \
             https:// unless this network is yours, such as a VPN."
        );
    }
    let device = Device::with(login)?;
    device.status()?;
    if let (_, Some(pass)) = device.login.secrets()?
        && !device.link(&pass.relay, Some(pass.opens), None)?
    {
        bail!("this pass is no longer valid");
    }
    device.exchange(Instant::now())?;
    device.login.save()?;
    println!("Signed in as {}. The server has:", device.login.device);
    show(&device, &device.status()?);
    println!("\nNext: `lore-engine connect`");
    Ok(())
}

fn link(url: &str) -> Result<()> {
    let device = Device::load()?;
    let (_, pass) = device.login.secrets()?;
    let url = client::address(url)?;
    if is_open_to_listeners(&url) {
        eprintln!(
            "With http:// others on the way can use your place at this relay. They cannot read \
             your memory. Better use https://."
        );
    }
    let opens = pass.map(|p| p.opens);
    if !device.link(&url, opens.clone(), None)? {
        eprintln!(
            "The relay does not know you yet. `lore-engine relay invite` there makes an invite."
        );
        let invite = ask_for("Invite")?;
        if invite.is_empty() || !device.link(&url, opens, Some(invite))? {
            bail!("this needs an invite");
        }
    }
    device.sync()?;
    device.exchange(Instant::now() + LAST_PATIENCE)?;
    show(&device, &device.status()?);
    Ok(())
}

fn pass(ask: &[&str], read_only: bool, unknown: bool) -> Result<()> {
    let device = Device::load()?;
    let project = device.project.key.clone();
    match ask {
        ["add", name] => {
            let name = name.to_string();
            let ask = PassRequest::Add {
                project: project.clone(),
                name: name.clone(),
                read_only,
            };
            println!("{}", device.client.passes(&ask)?);
            eprintln!(
                "\nThis is the pass {name} for {project}. It is shown only now. Whoever has it can \
                 read{} the memory of this project, and of no other. To use it, start an engine \
                 there:\n  \
                 lore-engine account add {name} --code\n  \
                 lore-engine serve\n  \
                 lore-engine login http://{DEFAULT_LISTEN}",
                if read_only { "" } else { " and add to" }
            );
        }
        ["list"] => {
            let list = device.client.passes(&PassRequest::List {
                project: project.clone(),
            })?;
            if list.is_empty() {
                println!("{project} has no passes.");
            }
            print!("{list}");
        }
        ["remove", name] => {
            let name = name.to_string();
            let more = device.client.passes(&PassRequest::Remove {
                project,
                name: Some(name.clone()),
            })?;
            println!(
                "Removed {name}. It gets nothing new. What it has already fetched stays there."
            );
            print!("{more}");
        }
        ["remove"] if unknown => {
            let ask = PassRequest::Remove {
                project,
                name: None,
            };
            print!("{}", device.client.passes(&ask)?);
        }
        _ => bail!("cannot do that. Run `lore-engine --help`"),
    }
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
    if let Some(link) = &status.link {
        println!(
            "  - let that server pass them on to your other engines, sealed, through {}",
            link.address
        );
    }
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
    device.exchange(Instant::now())?;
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
