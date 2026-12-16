# agent-spec

A declarative map of where coding-agent harnesses (Claude Code, Codex, Factory Droid, OpenCode, ...) keep
their files: skills, agents, commands, settings, MCP config, transcripts, credentials. One JSON file per
harness, a JSON Schema, and reference loaders for TypeScript, Python and Go.

It exists so that tools which install into, harvest from or scan these locations read one source instead of
each hardcoding its own copy.

Status: pre-1.0 and unpublished. Five harnesses are authored (`shared`, `claude`, `codex`, `factory`,
`opencode`). Many entries are still `unverified`; see "Confidence" below.

Seven files (`antigravity-cli`, `command-code`, `crush`, `grok`, `kimi`, `kiro`, `omp`), and the transcript
entries of `pi`, `opencode`, `copilot` and `gemini`, describe only where transcripts and memory are read
out. They were taken from the source of [ai-memory](https://github.com/akitaonrails/ai-memory) 3.6.5
(commit 10acfdf), not from the vendors or from a machine, so every one of them is `unverified`, cites the
ai-memory file and lines it came from, and resolves only when a consumer asks for `minConfidence:
"unverified"`. They have no install surfaces, which keeps them out of the agentdist parity table
(`NOT_IN_AGENTDIST` in test/agentdist-parity.test.ts).

## Layout

```
harnesses/<id>.json            hand-edited source, one file per harness (shared.json is the pseudo-harness
                               for directories several harnesses read, such as ~/.agents/skills)
cli-search.json                shared executable search directories by platform (currently macOS)
encodings.json                 named path encodings (identity, claude-path-v1)
schema/v1/                     JSON Schema 2020-12: harness, bundle and conformance-group files
bundle/harnesses.json          GENERATED and committed: every harness and the encodings in one file,
                               for consumers with no build step (pnpm run bundle)
bundle/bundle.go               Go package `bundle`: that same file, embedded with go:embed
go.mod                         one Go module at the root (github.com/krishchow/agent-spec), standard
                               library only; its `ignore` directive keeps ./... out of node_modules and dist
loaders/ts/src/                TypeScript loader (the package's `.` export)
loaders/python/agent_spec.py   Python loader: one file, standard library only, Python 3.9
loaders/go/                    Go loader: package `agentspec`, standard library only
conformance/                   cases every loader must pass, and the semantics they pin (README.md)
crosscheck/                    vendored snapshots this data is compared with, offline: agent-config's
                               agents.json (with an id map and explained exceptions) and agentdist's
                               install-location table
scripts/                       lint-invariants, build-bundle, crosscheck, refresh-snapshot, check-go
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
- **Memory stores** are described for reading out, never for writing back: `index` names the file of an
  `items` store that is its index and not an item, `frontmatter` lists the YAML fields of a markdown
  memory (name, JSON Pointers to try, type, allowed values), and `database` names the table and columns
  of a sqlite store. Loaders pass all three through untouched.

### Reading Codex memory records

Resolve both `memory-db.user` and `state-db.user` in the same environment. Include the `state` kind
when filtering the spec. The memory glob matches both `memories_1.sqlite` and `memories_v2_1.sqlite`.
Each row of `stage1_outputs` describes a thread. Read all nonempty `database.columns.text` fields.
A row can have a rollout summary even when the raw memory is empty.

- `database.definitions` maps SQL column names to declared types, nullability, key status and meaning.
  A missing `primaryKey` means false. Timestamp units are included where verified.
- `database.projectJoin.entry` identifies the target entry in the same harness. Left join
  `localColumn` to `targetColumn` in its `database.table` (here, `stage1_outputs.thread_id` to
  `threads.id`). Read `cwd`, `repoUrl` and `rolloutPath` using the target column names in the join.
  Keep records with missing threads or Git remotes. A working directory can be a subdirectory of a repo.

Both metadata blocks are optional. Consumers handle SQLite access. The
[synthetic fixture](conformance/fixtures/codex-memory.sql) exercises the mapping without user data.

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
- **Go:** import `github.com/krishchow/agent-spec/bundle` for the data and
  `github.com/krishchow/agent-spec/loaders/go` (package `agentspec`) for the loader. The module has no
  dependencies; a consumer that vendors this repository as a submodule needs one `replace` line.

  ```go
  spec, err := agentspec.Parse(bundle.JSON)
  env := agentspec.Env{Home: home, ProjectRoot: repo, Platform: agentspec.Platform(runtime.GOOS)}
  stores, err := spec.ResolvePaths("claude", env, agentspec.Filter{Kind: []string{"memory"}})
  for _, store := range stores {
      frontmatter, err := store.FrontmatterSpec() // typed `frontmatter`; nil when the entry states none
      _ = store.Index                              // "{project}/memory/MEMORY.md"
      _ = store.Definition                         // the entry's own JSON, for fields the loader does not type
  }
  ```

  `bundle.JSON` is `bundle/harnesses.json` itself, embedded at compile time, so it cannot differ from
  the committed file; `pnpm run bundle:check` keeps that file fresh and fails if `bundle.go` stops
  embedding it or a second JSON file appears beside it.
- All three loaders are pure: the caller passes `home`, `projectRoot`, the variables to honour, the
  platform and an optional `exists` callback, and the loader reads neither the process environment nor
  the filesystem. `home` and `projectRoot` are used as given, so pass absolute paths to get absolute
  results. Paths follow POSIX rules on every host. The exact semantics are in `conformance/README.md`.

### The three loaders, name for name

| TypeScript             | Python                   | Go (`*agentspec.Spec` methods unless noted)                       |
| ---------------------- | ------------------------ | ----------------------------------------------------------------- |
| `parseSpec`            | `parse_spec`             | `agentspec.Parse(bytes)`                                          |
| `loadSpec()`           | `load_spec(path)`        | `agentspec.Parse(bundle.JSON)` (no file access)                   |
| `resolveCliCandidates` | `resolve_cli_candidates` | `ResolveCLICandidates(harness, env)`                              |
| `resolveRoot`          | `resolve_root`           | `ResolveRoot(harness, root, scope, env)`                          |
| `resolvePaths`         | `resolve_paths`          | `ResolvePaths(harness, env, filter)`                              |
| `findSurface`          | `find_surface`           | `FindSurface(harness, kind, scope, env)`                          |
| `itemPath`             | `item_path`              | `ResolvedPath.ItemPath(values)`                                   |
| `encode`               | `encode`                 | `Encode(encoding, value)`                                         |
| `relocatingVars`       | `relocating_vars`        | `RelocatingVars(harness)`; `AllRelocatingVars()` is every harness |
| `unsupportedReason`    | `unsupported_reason`     | `UnsupportedReason(harness, kind, scope)`                         |
| (none)                 | `subset`                 | `Subset(SubsetOptions{Harnesses, Kinds})`                         |

Where the other two throw, Go returns an `error` that wraps one of the package's sentinel errors
(`ErrUnknownHarness`, `ErrInvalidEnv`, ...). A Go result is a typed struct whose JSON form uses the
TypeScript field names. On top of it, each `ResolvedPath` carries `Raw` (the entry's JSON, byte for
byte) and `Definition` (the same, or the target's for a ref), and the descriptive fields decode on
request: `FrontmatterSpec()`, `DatabaseSpec()`, `SessionSpec()`, next to the `Index` string.

The schema `$id` is `https://krishchow.github.io/agent-spec/schema/v1/harness.schema.json`. That host is a
proposal and nothing is served there yet.

### Finding CLI executables

Call `spec.ResolveCLICandidates("codex", agentspec.Env{Home: "/Users/me", Platform: "darwin"})`
in Go. Each result describes a place to check.

- A result with only `path` names a possible executable, such as `/opt/homebrew/bin/codex`.
- A result with `path` and `versionSuffix` describes a version manager. For example, enumerate
  immediate child directories of `/Users/me/.nvm/versions/node` and append `bin/codex` to each.
  Treat all paths as literal strings, including spaces and shell metacharacters.

The loader combines harness-specific `cli.installPaths` with `cli.names` under the directories
in `cli-search.json`. The macOS list covers common user prefixes, package managers and system
locations. These are search hints. Any given candidate may be absent, a shim or a different tool
with the same name. The caller checks executability and identity as the target user, deduplicates
links, preserves explicit choices and handles ambiguity. Discovery never authorizes running a binary.

## Development

Node 22 and pnpm. Go 1.27 for the Go loader; without a `go` binary `check` prints that it skipped the Go
stage (CI sets `REQUIRE_GO=1`, which makes that a failure).

```
pnpm install
pnpm run check      # lint + bundle freshness + typecheck + build + test + python conformance + check:go
pnpm run check:go   # gofmt, go vet ./..., go test ./... (the Go conformance run)
pnpm run lint:spec  # schema + invariants only
pnpm run format     # biome, including the JSON under harnesses/
```

`check` is fully offline. Licensed under MIT; see `LICENSE`.
