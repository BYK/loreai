# Lore engine

The first piece of Lore's engine in Rust: one program that keeps the memory of your coding agents and lets them search
it. It runs the same way on a laptop, in a sandbox or on your own server.

It does not replace the TypeScript engine yet. Distillation, knowledge entries, entities, reranking, teams and importing
what the TypeScript engine has synced are still missing.

## Try it

You need Rust 1.89 or newer, a C compiler and Perl (for OpenSSL).

```sh
cargo install --git https://github.com/BYK/loreai --branch rust-engine lore-engine

# Where the memory lives
lore-engine account add me      # prints a code, once
lore-engine serve

# On each device, this one included
lore-engine login http://127.0.0.1:7411
lore-engine connect             # says what it will do, and asks
```

If you use the TypeScript version, run `lore connect --remove` first, or your agents get two recall tools. For other
devices, put a reverse proxy with HTTPS in front of the server, or use a VPN.

`connect` adds a plugin with two tools, `recall` and `recall_read`, to Claude Code and Codex. For Meh, it prints a
command to add as a connector. While an agent is open, new lines of all session files on the device are sent every 30
seconds, and once more when it closes.

## An engine on every device

Instead of one server for all devices, each device or sandbox can search its own copy. A relay passes new sessions
between them, sealed, and cannot read any. It can run anywhere, for example on a small public server behind HTTPS.

```sh
# Where the relay lives
lore-engine relay serve
lore-engine relay invite        # one for each account, not for each device

# On the first device, where the engine runs as above
lore-engine link https://relay.example.com

# On every other device, with the same code
lore-engine account add me --code
lore-engine serve
lore-engine login http://127.0.0.1:7411
lore-engine link https://relay.example.com
lore-engine connect
```

**For a sandbox, make a pass and not a copy of your code.** In the project's folder, run
`lore-engine pass add "build box"`, with `--read-only` if you like. Then do the same as on another device, with the pass
in place of the code. It does not need `link`. The sandbox gets this project's memory and sends back what happens in this
project, and it cannot reach any other. It has to know the project by the same `origin` remote.
`lore-engine pass remove "build box"` makes a new key for the project, so the sandbox gets nothing new. What it has
fetched before stays there.

## Settings of the server

| Variable | Default | |
| --- | --- | --- |
| `LORE_LISTEN` | `127.0.0.1:7411` | |
| `LORE_DATA` | `~/.local/share/lore-server` | |
| `VOYAGE_API_KEY` | | Turns on search by meaning, through Voyage |
| `LORE_EMBED_PROVIDER` | `voyage` with a key, else `none` | `voyage`, `openai` or `none` |
| `LORE_EMBED_MODEL` | `voyage-4-lite` | |
| `LORE_EMBED_DIMENSIONS` | 1024 for Voyage | A multiple of 64 |
| `LORE_EMBED_URL` | Voyage's | For `openai`: any server with OpenAI's embeddings API, such as `http://gpu:8080/v1` |
| `LORE_EMBED_KEY` | | For `openai`. Voyage's key is never sent there |
| `LORE_EMBED_QUERY_PREFIX`, `LORE_EMBED_DOCUMENT_PREFIX` | | For open models that want one |

The relay reads `LORE_RELAY_LISTEN` (`127.0.0.1:7412`) and `LORE_RELAY_DATA` (`~/.local/share/lore-relay`).

For a setup where no text leaves your own machines, use `openai` with an open model that you host. Without an embedder,
recall matches words only. After a change of model, everything is embedded again.

## Who can read what

- **On disk, nothing is readable.** Text, titles, project names, vectors and the search index are in one SQLCipher file
  per account. Its key comes from the account's code, which the server shows once and does not store.
- **While an account is in use, the engine can read its memory**, because it does the searching. The key comes with each
  request and is dropped about five minutes after the last one. So run the engine where you would open your files: on your
  device, in a sealed sandbox, or on your own server. It is not made for a host that should not see your memory.
- **The embedder sees** what you and your agents said, and each search. It does not see tool calls or their output.
- **Session files can hold secrets.** They are sent to your server like the rest of the text.
- **Whoever has the code has the memory.** On a device it is in `~/.local/share/lore-engine/login.json`, which only your
  user can open. If you lose every copy, the memory cannot be opened again.

### The relay

- **It sees** public keys, which of them read and write which project under a made-up name, and the sizes and times of
  records. It does not see text, titles, project names, the names of passes, or any key.
- **Every project has its own key.** Records are sealed with it in the envelope of `packages/core/src/crypto`. The key is
  wrapped for each reader and signed for by the owner, so the relay cannot slip in one of its own.
- **Engines do not trust it.** Records that it changed, moved, repeated or made up are left out, and `status` says so. If
  it loses records, the engines send theirs again. If it brings back a key from before a pass was removed, sending stops.
- **It can still hold things back**, such as the news that a pass was removed, from a device that has not heard of it yet.
- **There is no limit** yet on how much an account may store there, and no way to delete records from it.

## How it works

- `src/harness.rs` reads the session files, `src/sync.rs` sends their new lines as short passages, and `src/mcp.rs` is
  the small server that an agent starts. None of them keeps an index.
- `src/server/store.rs` is one account's store. Sending a passage twice changes nothing, so clients can always start over.
- `src/server/search.rs` ranks by words (FTS5) and by meaning, and merges both by place.
- `src/server/vectors.rs` holds one bit per number in memory for a first pass, and puts the best 200 in order with the
  full vectors from disk.
- `src/server/exchange.rs` keeps the store in step with other engines, `src/crypto.rs` holds everything about keys and
  sealing, and `src/relay.rs` is the relay.
- `src/server/embed.rs` talks to the embedder. When it fails, passages wait and recall uses words.

## Work on it

```sh
cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

`tests/end_to_end` runs the real program with several pretend devices, a stand-in for the embedder, and a relay that does
not play fair.
