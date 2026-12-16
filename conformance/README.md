# Conformance cases

Every loader (TypeScript, Python, Go, or a consumer's own adapter) must pass every case in `cases/*.json`.
Each file is one group, validated by `schema/v1/conformance.schema.json`.

| Loader     | Runner                               | Run with               |
| ---------- | ------------------------------------ | ---------------------- |
| TypeScript | `test/conformance.test.ts`           | `pnpm run test`        |
| Python     | `loaders/python/test_conformance.py` | `pnpm run test:python` |
| Go         | `loaders/go/conformance_test.go`     | `pnpm run check:go`    |

A runner skips nothing. The Go runner also fails on a group, case, `args`, `env` or `filter` field it does
not know, so a new kind of case cannot pass by being ignored.

## Group file

| Field     | Meaning                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `group`   | Equals the filename stem.                                                                                                                                                                                                                                                                                                                                                      |
| `spec`    | Optional. A complete spec in bundle shape (`{specVersion, cliSearchDirs?, encodings?, harnesses}`) that the group's cases run against. When absent, the cases run against the repository's `harnesses/*.json`, `cli-search.json` and `encodings.json`. Inline harness ids start with `fx-` (plus a synthetic `shared`); they are fixtures, not statements about any real tool. |
| `lenient` | `true` when the inline spec deliberately holds values from a future minor version. It is not schema-valid; loaders must still accept it.                                                                                                                                                                                                                                       |
| `cases`   | The cases.                                                                                                                                                                                                                                                                                                                                                                     |

## Case

```json
{
  "name": "claude: CLAUDE_CONFIG_DIR moves .claude.json",
  "op": "findSurface",
  "args": { "harness": "claude", "kind": "mcp", "scope": "user" },
  "env": {
    "home": "/h/u",
    "projectRoot": "/r",
    "platform": "darwin",
    "vars": { "CLAUDE_CONFIG_DIR": "/alt" },
    "existing": []
  },
  "expect": [
    { "path": "/alt/.claude.json", "keyPath": ["mcpServers"], "format": "json", "install": "preferred" }
  ]
}
```

- **`env.existing`** stands in for the `exists` callback: `exists(p)` is true exactly when `p` is listed. When the key is absent the loader gets **no** callback at all.
- **`env.projectRoot`** absent, `null` or empty means no project.
- **`env.home`** must be a non-empty string; otherwise every resolving operation throws.
- **`expectError: true`** replaces `expect`: the call must throw or raise.
- **`provisional: true`** marks an expectation that pins unverified tool behaviour. It still runs and must pass.

### Arguments per `op`

| `op`                   | `args`                       | Call                                                                                                                                                 |
| ---------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveCliCandidates` | `harness`                    | `resolveCliCandidates(spec, harness, env)`                                                                                                           |
| `resolveRoot`          | `harness`, `root`, `scope`   | `resolveRoot(spec, harness, root, scope, env)`                                                                                                       |
| `resolvePaths`         | `harness`, `filter?`, `ids?` | `resolvePaths(spec, harness, env, filter)`. `ids` is applied by the runner afterwards: keep only results with a listed id, in result order.          |
| `findSurface`          | `harness`, `kind`, `scope`   | `findSurface(spec, harness, kind, scope, env)`                                                                                                       |
| `itemPath`             | `harness`, `id`, `values`    | Resolve the harness with `minConfidence: "unverified"` and `includeDeprecated: true`, take the result with that id, call `itemPath(result, values)`. |
| `encode`               | `encoding`, `value`          | `encode(spec, encoding, value)`                                                                                                                      |
| `relocatingVars`       | `harness?`                   | `relocatingVars(spec, harness)`                                                                                                                      |
| `unsupportedReason`    | `harness`, `kind`, `scope`   | `unsupportedReason(spec, harness, kind, scope)`                                                                                                      |

`filter` uses the TypeScript field names: `scope`, `kind`, `class`, `access` (each one value or a list), `installable`, `minConfidence`, `includeDeprecated`.

### Comparing `expect` with the result

- An **object** matches an object; only the keys `expect` states are compared, recursively.
- An **array** matches an array of the same length, element by element (each element by these same rules).
- **`null`** matches null, undefined/None, and an absent key. This is how a case says "no `install`".
- Anything else must be equal.

## Semantics the cases pin

These complete section 4.3 of the design where it left a choice open.

### CLI candidates

Return all resolved user-scope `cli.installPaths` candidates in order, ignoring the existence
callback. Then, for each `cliSearchDirs[platform]` directory in declaration order, append each
`cli.names` name in order. A home directory is relative to the supplied home, a system directory
is absolute. Emit `{path}` for a literal executable. For a directory with `versionBin`, emit
`{path, versionSuffix}` where path is the directory and the suffix is versionBin joined with
the name. The caller may insert one child directory between them. Keep the first occurrence of
each identical record. Missing CLI metadata gives an empty list. Older bundles with no shared
directories still resolve installPaths. No PATH lookup, directory enumeration or executable probe
occurs in the loaders.

**Candidates and paths**

- A candidate is skipped when its `os` does not include the platform, when its `env` variable is unset, empty or not absolute (does not start with `/`), or when its base cannot be resolved (`project` without `projectRoot`, a `root:` that does not resolve).
- `candidates` lists every candidate that survives that, in order, without duplicates, **whether or not its `when: "exists"` holds**. `path` is the first of them whose `when` holds; with no `exists` callback a `when: "exists"` candidate is never chosen.
- A candidate without `os` applies on every platform, so it is listed in `candidates` even after an OS-specific one has been chosen. Data that means "elsewhere, this path" tags the fallback with its own `os`; the chain then yields nothing on the platforms it does not name.
- `home` and `projectRoot` are used as given. Results are absolute when they are; a symbolic value (`~`, `<project>`) is carried through unchanged. A `projectRoot` that is absent, null, empty or not a string means there is no project. A `home` that is not a non-empty string throws.
- `root:<name>` contributes the root's chosen path only.
- Paths are joined, then normalized: `.` and `..` folded, repeated slashes collapsed **including a leading `//`** (Python's `posixpath.normpath` keeps that one), no trailing slash. Nothing is expanded (`~` is not special) and no symlink is resolved.
- An entry with no chosen path is omitted. Nothing throws for a missing project or scope. An unknown harness id throws.

**Refs**

- A ref inherits `kind`, `nativeName`, `scope`, `class`, `shape`, `layout`, `bundle`, `nested`, `format`, `keyedBy`, `session`, `index`, `frontmatter`, `database`, `mayContainSecrets` and `sections` from its target. Inherited sections lose their `install`. `access`, `install`, `confidence` and `deprecated` are the ref's own. `origin` names the target.
- If the ref has its own `at`, that chain is resolved in the ref's harness and wins whenever it yields a path; the target's chain is not consulted and adds no candidates. Otherwise the target's chain is resolved in the target harness's roots.
- A ref whose target is missing, or is itself a ref, is skipped.

**`resolvePaths`**

- File order. Defaults: `minConfidence: "observed"`, `includeDeprecated: false`.
- `kind` matches the entry's own kind, never its sections. `installable` is true when the entry or any of its sections has `install`.
- `mayContainSecrets` is `true` on a result whose entry (or ref target) sets it, and absent otherwise.
- Results share nothing with the spec or with each other: a caller may modify what it gets back.
- `globs`: a file is its path; a dir is `path/**`; items are `path/` + (`**/` if `nested`) + the layout with every `{placeholder}` replaced by `*`, plus, for a `bundle`, the same with the layout's last segment replaced by `**`.
- `index`, `frontmatter` and `database` are copied to the result exactly as the entry (or a ref's target) states them, and are absent when it states none. The loader does not interpret them: they change neither `path` nor `globs` nor `itemPath`, so the item glob of a store still matches its index file, and leaving the index out of a listing is the consumer's job.

**`findSurface`**

- No confidence or deprecation filter; each surface carries `confidence` and `deprecated`.
- An entry contributes one surface per section of the kind (with `keyPath`). When it has no section of the kind and its own kind matches, it contributes itself, without `keyPath`: a `settings` file whose sections are `mcp` and `hook` is the settings surface, and a `hook` file with a `hook` section is listed once, through the section.
- Sorted `preferred`, `supported`, then everything else (no `install`, or an `install` value the loader does not know); file order within each.
- Surface fields: `harness`, `id`, `origin`, `shape`, `path`, `candidates`, `format`, `confidence`, `deprecated`, and when present `keyPath`, `keyPathAlternates`, `layout`, `bundle`, `nested`, `install`.

**`itemPath`**

- `path` + `/` + layout with placeholders substituted. Values are used as given. Throws for a non-`items` entry, a layout containing `*`, a missing value, or a value that is empty, `.`, `..`, or contains `/`.

**`encode`**

- Throws when the encoding is not declared in the spec's `encodings`, or is declared but not implemented by the loader. `claude-path-v1` works on UTF-16 code units.

**`relocatingVars`**

- Sorted, unique names of every `env` candidate in the harness's roots, entry chains and `cli.installPaths`; for a ref without its own `at`, also the target's chain and the roots it passes through. The `XDG_*_HOME` variables behind `xdg-*` bases are **not** listed. Without a harness: the union. An empty harness id is not "without a harness": it is an unknown harness and throws.

**`unsupportedReason`**

- The first `unsupported` row with that kind whose `scopes` include the scope, as `{reason, use?}`; otherwise undefined/None.

**Forward compatibility**

- Unknown fields are ignored. An entry with an unknown `kind`, `scope` or `shape`, or with an unknown `base` anywhere in its chain, is skipped. An unknown `class` is reported as `secret`.
- A candidate with an unknown `when` is never chosen but stays in `candidates`, exactly like `when: "exists"` without a callback. An unknown `install` still makes the entry installable and sorts after `supported`. An unknown `confidence` ranks below `unverified`; an unknown `minConfidence` means the default, `observed`.
- "Unknown" is decided by exact membership in the v1 sets. A value that happens to name a built-in property of the host language (`constructor`, `toString`, `__proto__`) is unknown like any other.
- `parseSpec` refuses a `specVersion` whose major is not 1 (tested per loader, not as a case).

## Typed loaders

The cases are written for the dynamic loaders. A typed one (Go) maps them like this:

- **Results** are marshalled to JSON under the TypeScript field names, then compared by the rules above.
  An absent optional field is omitted, so it meets an expected `null`.
- **Throws** means the call returns a non-nil error. `resolveRoot` returning undefined/None is `ok == false`.
- **`relocatingVars` without a harness** is `AllRelocatingVars()`. `RelocatingVars("")` is an unknown harness and fails,
  as an empty id does in the other loaders.
- **`env.vars`** is a string map: an unset variable is a missing key. **`env.projectRoot`** null or absent
  is the empty string.
- **Values no case states** and a typed result cannot carry are dropped rather than passed through: a
  non-string `access`, `format`, `confidence`, `install`, `layout`, `nativeName` or `index` reads as
  absent, and `bundle`/`nested` are `true` or absent (an explicit `false` is not kept). Whether an entry
  is installable is still decided on the entry as written, so an `install` of any type counts. The raw
  entry (`Raw`, `Definition`) keeps everything.
- **`claude-path-v1`** counts UTF-16 code units from UTF-8 input: one per code point up to U+FFFF, two
  above. A lone surrogate cannot occur in a Go string; JSON decoding turns it into U+FFFD, which is one
  unit, the same count the other loaders give the surrogate. A byte that is not UTF-8 is one dash.
