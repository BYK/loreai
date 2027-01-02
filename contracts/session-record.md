# Session record

One message or event of a conversation: who, in which thread and project, with which harness,
when, and what. Harness adapters and Lore's app write them. The memory engine and the thread
pages read them.

A record is a JSON object in UTF-8. Examples: [session-records.json](examples/session-records.json).

```json
{
  "v": 1,
  "id": "zX0…",
  "thread": "Qm3…",
  "project": "11111111-0000-4000-8000-000000000001",
  "at": 1767348000000,
  "after": "b7K…",
  "sender": { "type": "agent", "account": "aaaaaaaa-…", "model": "claude-opus-5-6" },
  "source": { "harness": "claude-code", "session": "5e551011-…", "entry": "e0000000-…" },
  "parts": [{ "type": "text", "text": "The token expires at once." }]
}
```

| Field | Needed | Meaning |
|---|---|---|
| `v` | yes | Always 1 |
| `id` | yes | The record's own ID |
| `thread` | yes | Lore's ID for the thread. Not the harness's session: one thread can hold sessions of several harnesses and people |
| `project` | yes | Lore's ID for the project |
| `at` | no | Milliseconds since 1970, by the sender's clock. Left out when unknown |
| `after` | no | The `id` of the record that this one follows. Shows where a conversation was rewound or split |
| `sender` | yes | Who said or did it, see below |
| `source` | yes | Where it was read: `harness`, and if known the harness's own `session` and `entry` IDs |
| `parts` | yes | What was said or done, in order |

`id`, `thread`, `project`, `after` and `account` are 1 to 64 characters from `A-Z a-z 0-9 _ -`.
All text is valid Unicode, without half surrogate pairs. Hashes are SHA-256 in base64url
without padding.

## Sender

| `type` | Who | `account` |
|---|---|---|
| `person` | Someone who typed it | Their account |
| `agent` | A model, including everything its tools returned | The person whose agent it is |
| `service` | Lore (`"name": "lore"`), or another program such as GitHub | The person it acts for |

`account` is missing only while nobody is signed in. It is filled in before the record is synced.
`model` and `name` are optional.

Two rules keep an agent from speaking for a person:

- What a tool returned belongs to the agent, even where a harness files it under "user", as
  Claude Code does.
- Only a record with the sender type `person` may count as an approval or an answer.

## Parts

| `type` | Fields | Meaning |
|---|---|---|
| `text` | `text` | Something said |
| `thinking` | `text` | The model's reasoning |
| `call` | `tool`, `input`, `call`?, `title`?, `changes`? | A tool was called. `input` is text, as the harness recorded it |
| `output` | `text`, `call`?, `error`? | What the tool returned |
| `answer` | `text`, `call`? | A person's answer to an agent's question or request |
| `summary` | `text` | The harness's own summary of what came before |
| `file` | `media`, `bytes`, `sha256`, `name`?, `records`? | An image or other file |
| `end` | `reason`, `text`? | A turn that didn't end normally: `stopped`, `failed`, `limit` or `refused` |

- `call` in an `output` or `answer` is the same string as in the `call` part it belongs to.
- `changes` lists changed files: `[{ "path", "before"?, "after"? }]`. A new file has no `before`
  and a deleted one no `after`. Both may be only the passage that changed. `input` then doesn't
  repeat that text, and may be empty.
- `records` lists the sealed records that hold the file's bytes, in order. Without it, the file
  was seen but not kept. The bytes never go into the session record itself.
- Any part may have `"clipped": true`, when its text was shortened before it was stored.

## IDs

Two programs that read the same session file must arrive at the same IDs, or the conversation
shows up twice. `list(…)` is defined in [sealed-record.md](sealed-record.md#building-blocks).

```
id     = base64url(SHA-256(list("lore-message-v1", harness, session, entry)))
thread = base64url(SHA-256(list("lore-thread-v1", harness, session)))
```

- `entry` is the harness's own ID for the line, such as `uuid` in Claude Code. Where it has none,
  as in Codex, it is the base64url SHA-256 of the line, without its line break.
- One line of a session file becomes one record.
- Lore's app may use random IDs instead, because it has to show a message before it is finished.
  It fills in `session` and `entry` once it knows them. A reader of session files skips an entry
  that is already recorded.
- When Lore continues a thread in another harness, the new session gets the existing thread's ID.

Across people, a record is known by its account together with its `id`. Nobody can replace
someone else's record by reusing the ID.

A record's project never gets rewritten. If two project IDs turn out to be the same project, the
project's own entry says so.

## Order

Sort by `at`. Where that is equal or missing, `after` decides, then the order in which the
records were written. Clocks differ between computers, so the order across people is only
approximate.

## From today's tables

| `temporal_messages` | Session record |
|---|---|
| `source_id` | `source.entry` |
| `session_id` | `source.session`, and `thread` by the rule above |
| `role` | `sender.type`: `user` becomes `person`, `assistant` becomes `agent` |
| `content` | `parts`, split at the separator. Tool output goes to the agent |
| `metadata` | `sender.model` |
| `distilled`, `tokens` | Not part of the record. Each device works them out |

Older messages lack some things for good: tool inputs, call IDs, images, and sometimes the
harness, which is then `"unknown"`.
