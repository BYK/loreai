# Folklore

The first piece of the new Lore. It gives Claude Code and Codex one shared memory of your earlier sessions, on the
subscriptions you already have. There is no account, API key or model call, and nothing leaves your computer.

## Try it

You need Rust 1.88 or newer, and Claude Code, Codex or both.

```sh
cargo install --git https://github.com/BYK/loreai --branch folklore folklore
folklore install
```

It says what it will change and asks once. Then start `claude` or `codex` as you always do, and ask about something from
an earlier session. `folklore uninstall` takes it out again, and asks before it deletes your history.

It works beside the current `lore`: it has its own name and its own index, and never opens Lore's database.

## What it does

- **Reads the session files that the agents already write**, in `~/.claude`, `~/.codex` and Meh's `~/.meh/accounts`. What
  you told one agent, the others can find.
- **Keeps your history and a search index** in `~/.local/share/folklore`, which only your user can open. The history is
  a compressed copy of the session files' own lines, including any secrets in them. It only grows: what an agent deletes
  or rewrites stays, and an update makes the index again from it. `folklore uninstall --delete-history` deletes it.
- **Adds one plugin** to both agents, with two tools: `recall` finds passages and `recall_read` shows what was said around
  one. At the start of a session, the agent hears how many earlier sessions the project has and the latest titles.
- **Keeps projects apart.** A search stays in the current repository unless the agent or you ask for all. Clones and
  worktrees with the same `origin` count as one.

In Claude Code it also adds one rule to `permissions.allow`, so that recall does not ask in each project.

## In Meh

Threads in [Meh](https://github.com/dcramer/meh) do not read your own plugins, so add it there once, under
**Settings > Connectors > Add your own**, with this command and your own home folder:

```
/home/you/.local/share/folklore/bin/folklore mcp
```

Threads then find what you did in the agents directly, and the agents find what was done in threads. Claude Code sees
recall at once there. Codex has to look for it with its tool search first, so mention "recall" if it does not.

## Not there yet

- Search is by words, not meaning. Voyage and Jev come with accounts.
- Old sessions are not distilled, and long sessions are not trimmed.
- Only Claude Code and Codex are read. Subagents' own transcripts are left out.
- Nobody has used it with a real model yet, only the real programs against a fake one.

## Work on it

```sh
cargo test && cargo clippy --all-targets && cargo fmt --check
```

`harness.rs` knows the two session formats, `index.rs` copies new lines into the history and
the index, `store.rs` has the tables, `search.rs` ranks and prints,
`mcp.rs` serves agents and `install.rs` adds and removes the plugin.
