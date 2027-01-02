# What the runner tells the app

Draft, not agreed yet. The runner starts Claude Code and Codex on someone's
computer. The app shows their threads. This folder holds everything the two
need to know about each other, so each can be built without the other.

| File | What it is |
|---|---|
| `messages.ts` | The contract: every message in both directions |
| `view.ts` | Turns the runner's events into what a screen shows, and reports broken rules |
| `stand-in.ts`, `serve.ts` | A runner that runs nothing and plays a recorded thread |
| `recordings/login-links.jsonl` | The recorded thread: each line is one message, with its time |
| `recordings/connectors/` | What the two ACP connectors really sent, before translation |
| `make-recording.ts` | Makes the recorded thread from those files |

Finished messages are session records, which belong to
`contracts/session-record.md`. The copy of their shape in `messages.ts` follows
that document.

## Try the stand-in

```sh
pnpm exec tsx contracts/runner/serve.ts --pace 3
curl -N http://127.0.0.1:3299/api/v1/runner/events
```

To use it from the interface's dev server, which passes only the runner's
addresses to it:

```sh
LORE_UI_RUNNER=http://127.0.0.1:3299 pnpm --filter @loreai/ui dev
```

`--drop 20` cuts every connection after 20 seconds, to try reconnecting. The
list starts with a finished thread, one that waits for an answer and one that
failed. A new thread plays the recording: three turns in Claude Code (a
question, two permissions, a message in the middle of a turn, a long answer),
then one in Codex after switching to it. After a "no" the recording can't
continue, so the stand-in says that and ends the turn.

## Rules that the types can't say

1. The runner saves a record before it sends it.
2. A record keeps the id of the draft that it replaces.
3. Records of a thread are numbered 1, 2, 3 without gaps. To catch up, the app
   sends `open` with the last number it has.
4. Drafts and open requests are sent again after every `open`, so the app
   forgets them when the connection drops.
5. `request` comes before the thread turns to `waiting`. `request_closed`
   comes before it leaves that state.
6. When a turn ends, no draft and no request is left open. Words that were on
   the screen become a record, also after a stop.
7. The runner fills in who sent a command, from the connection. A command never
   says so itself.
8. If the app gets no reply, it sends the same command again with the same id.
9. A screen that can't keep up is disconnected, and catches up through `open`.

Pass everything the real runner sends to `apply()` in `view.ts` in its tests.
It returns a list of broken rules, which has to stay empty.

## Record again

The files in `recordings/connectors/` came from `claude-agent-acp` 0.120.1 and
`codex-acp` 2.18.0 on Linux, with real Claude Code and Codex programs and a
scripted model. Messages about settings, sign-in and token use were taken out,
and folder names replaced. After changing them or the translation, run
`pnpm exec tsx contracts/runner/make-recording.ts`.
