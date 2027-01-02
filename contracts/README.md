# Contracts

What the parts of Lore agree on. Anything that reads or writes one of these formats, in any
language, follows the document here and passes the examples.

| Contract | What it fixes |
|---|---|
| [Session record](session-record.md) | One message or event of a conversation |
| [Sealed record](sealed-record.md) | How records are encrypted and signed, and how keys are passed on |

## Rules

- **The examples are frozen.** Data in these formats is stored for years, and we can't convert
  what we can't read. If an example stops working, the code is wrong. Add new examples, but
  don't change or regenerate old ones.
- **Adding is fine.** A new optional field, part type or kind of record needs no new version.
  Readers keep what they don't know and pass it on unchanged.
- **Anything else gets a new name**, such as a new `kind`. The old one stays readable.
- **A person approves every change here**, before the code that depends on it.

`packages/core/test/stored-formats.test.ts` runs the examples against the TypeScript code.
