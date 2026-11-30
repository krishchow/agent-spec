# agent-spec

A declarative map of where coding-agent harnesses (Claude Code, Codex, Factory Droid, OpenCode, ...) keep
their files: skills, agents, commands, settings, MCP config, transcripts, credentials. One JSON file per
harness, a JSON Schema, and (in progress) reference loaders for TypeScript and Python.

It exists so that tools which install into, harvest from or scan these locations read one source instead of
each hardcoding its own copy.

Status: pre-1.0 and unpublished. Five harnesses are authored (`shared`, `claude`, `codex`, `factory`,
`opencode`). Many entries are still `unverified`; see "Confidence" below.

## Layout

```
harnesses/<id>.json            hand-edited source, one file per harness (shared.json is the pseudo-harness
                               for directories several harnesses read, such as ~/.agents/skills)
encodings.json                 named path encodings (identity, claude-path-v1)
schema/v1/                     JSON Schema 2020-12: harness, bundle and conformance-group files
bundle/harnesses.json          GENERATED and committed: every harness and the encodings in one file,
                               for consumers with no build step (pnpm run bundle)
loaders/ts/src/                TypeScript loader (the package's `.` export)
loaders/python/agent_spec.py   Python loader: one file, standard library only, Python 3.9
conformance/                   cases every loader must pass, and the semantics they pin (README.md)
crosscheck/                    vendored snapshots this data is compared with, offline: agent-config's
                               agents.json (with an id map and explained exceptions) and agentdist's
                               install-location table
scripts/                       lint-invariants, build-bundle, crosscheck, refresh-snapshot
test/                          vitest: schema, invariants, conformance, bundle, crosscheck, agentdist parity
```

## The format in one screen

- **Location = candidate chain.** `at` (and each root) is an ordered list of candidates; the first
  applicable one wins. A candidate is `{base | env, path?, os?, when?: "exists"}`. Bases: `home`,
  `project`, `xdg-config|data|state|cache`, `system`, `root:<name>`.
- **Env rule.** An `env` candidate applies only if the variable is set, non-empty and absolute.
- **Entries** have a stable `id` (`skills.user`), a `kind`, a `scope` (`user`, `project`, `managed`), a
  `class` (`authored`, `accumulated`, `config`, `cache`, `secret`) and a `shape` (`file`, `dir`, `items`).
  For `items`, `layout` (`{name}/SKILL.md`) describes one item; globs are derived from it.
- **Sections.** A config file is listed once; the surfaces inside it (`mcp`, `hook`) are `sections` with a
  literal `keyPath` array.
- **Refs.** `{"ref": "shared#skills.user"}` says this harness uses another harness's location. A ref may
  carry its own `at` chain when it must not follow the owner's relocation variable.
- **Install targets** are marked `install: "preferred" | "supported"`, on an `items` entry or on a section.
- **Transcripts** carry a `session` block: per identity field, locators of the form
  `{from: "path", segment}` or `{from: "record", select, pointer}`.

## Confidence

Every entry states how it is known:

| `confidence` | Requires                                                    |
| ------------ | ----------------------------------------------------------- |
| `documented` | vendor `sources` URLs and a `verified` date                 |
| `observed`   | `evidence` (version, how it was seen) and a `verified` date |
| `unverified` | a `note` saying what is unchecked; no `verified` date       |

Consumers choose a minimum confidence. `pnpm run lint:spec` prints the counts per harness and fails on an
unverified entry without a note, and on a `verified` date that is impossible or in the future. Do not
promote an entry to `documented` without a vendor URL that actually states the path.

## Secrets

- `class: "secret"` marks credential stores and anything not yet shown to be free of them. No `dir` or
  `items` entry may cover a secret entry's location unless it is secret itself (lint rule
  `secret-containment`).
- `mayContainSecrets: true` marks a `class: "config"` file that is not a credential store but routinely
  carries tokens: MCP server `env` and `headers`, settings `env` blocks. The linter requires it on every
  config-class MCP or settings file. Redaction itself stays in the consumer.

## How consumers read it

- **No build step (git submodule, scripts):** read `bundle/harnesses.json` or `harnesses/<id>.json` with
  any JSON parser; these paths are part of the compatibility contract. `loaders/python/agent_spec.py`
  resolves them with the standard library alone.
- **Node:** `loaders/ts` is the package's entry point (`loadSpec`, `resolvePaths`, `findSurface`, ...). The
  package is `private` until the name and schema host are confirmed.
- Both loaders are pure: the caller passes `home`, `projectRoot`, the variables to honour, the platform
  and an optional `exists` callback. `home` and `projectRoot` are used as given, so pass absolute paths to
  get absolute results. The exact semantics are in `conformance/README.md`.

The schema `$id` is `https://krishchow.github.io/agent-spec/schema/v1/harness.schema.json`. That host is a
proposal and nothing is served there yet.

## Development

Node 22 and pnpm.

```
pnpm install
pnpm run check      # lint + typecheck + build + test + python conformance + bundle freshness
pnpm run lint:spec  # schema + invariants only
pnpm run format     # biome, including the JSON under harnesses/
```

`check` is fully offline. Licensed under MIT; see `LICENSE`.
