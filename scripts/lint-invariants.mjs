#!/usr/bin/env node
// Invariant linter for harnesses/*.json and encodings.json.
//
// JSON Schema covers the shape of one file. This script covers what a schema
// cannot: cross-field, cross-entry and cross-file rules. Every rule has an id
// (see RULES), and every violation names the file, the entry and the rule.
//
// CLI:   node scripts/lint-invariants.mjs [--root <repo dir>] [--quiet]
//        Validates every harness file against schema/v1/harness.schema.json,
//        then runs the invariants. Exits 1 on any violation.
// API:   lintSpec({ files, encodings }) -> Violation[]   (pure, no I/O)

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Rule id -> what it enforces. The test suite seeds one violation per rule. */
export const RULES = {
  "harness-id-filename": "A harness file's `id` equals its filename stem.",
  "harness-id-unique": "No two harness files share an `id`.",
  "pseudo-only-shared":
    "Only `shared` is `pseudo`, and it is; a pseudo-harness has no `roots.config` and no `cli`.",
  "config-root-required": "Every non-pseudo harness defines `roots.config.user`.",
  "entry-id-unique": "Entry ids are unique within a harness file.",
  "id-scope-suffix": "The suffix of an entry id equals the entry's scope.",
  "no-project-local": "`project-local` scope is reserved and may not appear in data in 1.x.",
  "root-exists": "Every `root:<name>` base names a root that is defined for the scope it is used at.",
  "roots-acyclic": "Roots may reference other roots, but not in a cycle.",
  "chain-last-unconditional":
    "The last candidate of every chain is unconditional apart from `os`: a `base`, with no `when`.",
  "path-no-dotdot": "No `path` contains a `..` segment.",
  "ref-resolves": "Every `ref` names an existing harness and entry.",
  "ref-one-hop": "A `ref` may not point at another `ref` entry.",
  "ref-equals-target":
    "A ref's own `at` chain resolves, under an empty environment, to exactly its target's path on every OS.",
  "confidence-sourcing":
    "`documented` needs non-empty `sources` and `verified`; `observed` needs `evidence` and `verified`; `unverified` has no `verified`.",
  "verified-date": "A `verified` date is a real calendar date and is not in the future.",
  "unverified-needs-note": "An `unverified` entry carries a `note` saying what is unchecked.",
  "secret-containment":
    "No `dir` or `items` entry covers the location of a `class: secret` entry of the same harness unless it is itself `secret`.",
  "may-contain-secrets":
    "A `class: config` entry that is an MCP or settings file (kind `mcp` or `settings`, or an `mcp` section) sets `mayContainSecrets: true`; a `class: secret` entry does not carry the flag.",
  "secret-not-installable": "`class: secret` entries have no `install` and no `sections`.",
  "credentials-secret": "`kind: credentials` implies `class: secret`.",
  "install-shape":
    "`install` on an entry requires `shape: items` and a `{name}` placeholder; on files it lives in `sections`.",
  "one-preferred":
    "At most one `install: preferred` per harness, kind and scope, across entries, sections and refs.",
  "duplicate-path":
    "No two non-ref entries of one harness resolve to the same location under the default environment on any OS.",
  "session-transcript-only": "`session` appears only on `kind: transcript` entries.",
  "layout-placeholders":
    "Every layout placeholder other than `{name}` is declared in `keyedBy`; every `keyedBy` segment and session path segment is a layout placeholder.",
  "layout-grammar": "A layout is a relative POSIX template with well-formed `{placeholder}`s.",
  "encoding-exists": "Every `keyedBy.encoding` is defined in encodings.json.",
  "encoding-shape":
    "Every encoding has a `rule`, a boolean `reversible` and a `confidence`, sourced like an entry.",
  "unsupported-conflict": "No installable entry, section or ref contradicts an `unsupported` row.",
  "index-layout":
    "`index` appears only on `shape: items` entries and is a relative template without `*` or `{name}` whose placeholders are all placeholders of the layout.",
  "frontmatter-markdown":
    "`frontmatter` appears only on `format: markdown` entries, and `values` only on a `string` field.",
  "database-mapping": "Database columns and project joins must agree with the declared mappings.",
  "database-sqlite": "`database` appears only on `format: sqlite` entries.",
  "memory-not-installable":
    "A `kind: memory` entry, a ref to one, and a `memory` section are read out, never installed into: no `install`.",
};

export const PLATFORMS = ["darwin", "linux", "win32"];
const SCOPES = ["user", "project", "managed", "project-local"];
const CONFIDENCES = ["documented", "observed", "unverified"];

// The environment the path-comparison rules resolve under: no variables set.
const LINT_HOME = "/home/u";
const LINT_PROJECT = "/project";
const XDG = {
  "xdg-config": ["XDG_CONFIG_HOME", ".config"],
  "xdg-data": ["XDG_DATA_HOME", ".local/share"],
  "xdg-state": ["XDG_STATE_HOME", ".local/state"],
  "xdg-cache": ["XDG_CACHE_HOME", ".cache"],
};

const isAbs = (v) => typeof v === "string" && v.startsWith("/");
const norm = (p) => {
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
};

/**
 * Minimal reference resolution, enough for the path-comparison rules. The real
 * loaders live in loaders/; this one exists so the linter has no dependency on
 * them. Semantics follow the design (4.3): a candidate applies if its `os`
 * matches, an `env` value is set, non-empty and absolute, and `when: exists`
 * holds (never, when no `exists` callback is supplied).
 *
 * @returns {{ path: string | undefined, candidates: string[] }}
 */
export function resolveChain(harness, chain, scope, env, seen = []) {
  const candidates = [];
  let chosen;
  for (const loc of chain ?? []) {
    if (loc.os && !loc.os.includes(env.platform)) continue;
    let base;
    if (loc.env !== undefined) {
      const v = env.vars?.[loc.env];
      if (isAbs(v)) base = v;
    } else if (loc.base === "home") {
      base = env.home;
    } else if (loc.base === "project") {
      base = env.projectRoot;
    } else if (loc.base === "system") {
      base = "/";
    } else if (typeof loc.base === "string" && Object.hasOwn(XDG, loc.base)) {
      const [name, fallback] = XDG[loc.base];
      const v = env.vars?.[name];
      base = isAbs(v) ? v : posix.join(env.home, fallback);
    } else if (typeof loc.base === "string" && loc.base.startsWith("root:")) {
      const name = loc.base.slice(5);
      const key = `${name}@${scope}`;
      if (!seen.includes(key)) {
        base = resolveChain(harness, harness.roots?.[name]?.[scope], scope, env, [...seen, key]).path;
      }
    }
    if (base === undefined) continue;
    const abs = norm(loc.path ? posix.join(base, loc.path) : base);
    candidates.push(abs);
    if (chosen !== undefined) continue;
    // Same as the loaders: only `exists` is a known condition, and an unknown one is never met.
    if (loc.when !== undefined && !(loc.when === "exists" && env.exists?.(abs))) continue;
    chosen = abs;
  }
  return { path: chosen, candidates };
}

const lintEnv = (platform) => ({ home: LINT_HOME, projectRoot: LINT_PROJECT, vars: {}, platform });

/**
 * Whether an entry resolved at `at` covers `target`: a `dir` covers everything strictly below it; `items`
 * cover what their layout matches (any depth when `nested`), and for a `bundle` the whole item
 * directory.
 */
export function covers(entry, at, target) {
  // The same location is duplicate-path's finding, not this one.
  if (entry.shape === "dir") return target !== at && target.startsWith(at === "/" ? "/" : `${at}/`);
  if (entry.shape !== "items" || typeof entry.layout !== "string") return false;
  if (!target.startsWith(`${at}/`)) return false;
  const relative = target.slice(at.length + 1);
  const segment = (text) =>
    text
      .split(/\{[^{}]*\}|\*/)
      .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*");
  const segments = entry.layout.split("/").map(segment);
  const prefix = entry.nested ? "(?:.*/)?" : "";
  if (new RegExp(`^${prefix}${segments.join("/")}$`).test(relative)) return true;
  if (!entry.bundle || segments.length < 2) return false;
  return new RegExp(`^${prefix}${segments.slice(0, -1).join("/")}/.+$`).test(relative);
}

/** Today's date plus one day, as YYYY-MM-DD in UTC: the slack covers an author east of UTC. */
const latestVerified = (now) => new Date(now + 86_400_000).toISOString().slice(0, 10);

/** Problems with a `verified` value: not a real calendar date, or in the future. */
export function dateProblems(verified, now = Date.now()) {
  if (verified === undefined) return [];
  if (typeof verified !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(verified)) {
    return [`verified "${verified}" is not a YYYY-MM-DD date`];
  }
  const parsed = new Date(`${verified}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== verified) {
    return [`verified "${verified}" is not a real calendar date`];
  }
  if (verified > latestVerified(now)) return [`verified "${verified}" is in the future`];
  return [];
}

const placeholders = (layout) => [...layout.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);

/**
 * @typedef {{ file: string, data: any }} HarnessFile
 * @typedef {{ rule: string, file: string, entry?: string, message: string }} Violation
 * @param {{ files: HarnessFile[], encodings: Record<string, any> }} spec
 * @returns {Violation[]}
 */
export function lintSpec({ files, encodings }) {
  /** @type {Violation[]} */
  const out = [];
  const byId = new Map();
  for (const f of files) {
    if (typeof f.data?.id !== "string") continue;
    if (byId.has(f.data.id)) {
      out.push({
        rule: "harness-id-unique",
        file: f.file,
        message: `harness id "${f.data.id}" is already used by ${byId.get(f.data.id).file}`,
      });
    } else {
      byId.set(f.data.id, f);
    }
  }

  lintEncodings(encodings, out);
  for (const f of files) lintHarness(f, byId, encodings, out);
  return out;
}

function lintEncodings(encodings, out) {
  const file = "encodings.json";
  const add = (entry, message) => out.push({ rule: "encoding-shape", file, entry, message });
  if (encodings === null || typeof encodings !== "object" || Array.isArray(encodings)) {
    add(undefined, "encodings.json must be an object mapping encoding name to definition");
    return;
  }
  if (!("identity" in encodings)) add("identity", 'the built-in "identity" encoding is missing');
  for (const [name, def] of Object.entries(encodings)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) add(name, "encoding names match ^[a-z][a-z0-9-]*$");
    if (def === null || typeof def !== "object") {
      add(name, "definition must be an object");
      continue;
    }
    if (typeof def.rule !== "string" || def.rule === "") add(name, "`rule` must be a non-empty string");
    if (typeof def.reversible !== "boolean") add(name, "`reversible` must be a boolean");
    if (!CONFIDENCES.includes(def.confidence)) {
      add(name, `\`confidence\` must be one of ${CONFIDENCES.join(", ")}`);
      continue;
    }
    // `identity` is definitional, not a claim about a vendor, so it needs no sourcing.
    if (name === "identity") continue;
    for (const message of sourcingProblems(def)) add(name, message);
    for (const message of dateProblems(def.verified)) {
      out.push({ rule: "verified-date", file, entry: name, message });
    }
  }
}

/** The sourcing rules shared by entries and encodings. */
function sourcingProblems(e) {
  const problems = [];
  const hasSources = Array.isArray(e.sources) && e.sources.length > 0;
  if (e.confidence === "documented") {
    if (!hasSources) problems.push("`documented` requires a non-empty `sources` list of vendor URLs");
    if (!e.verified) problems.push("`documented` requires a `verified` date");
  } else if (e.confidence === "observed") {
    if (!e.evidence) problems.push("`observed` requires `evidence` (version and how it was seen)");
    if (!e.verified) problems.push("`observed` requires a `verified` date");
  } else if (e.confidence === "unverified") {
    if (e.verified) problems.push("`unverified` must not carry a `verified` date");
  }
  return problems;
}

function lintHarness(f, byId, encodings, out) {
  const h = f.data;
  const file = f.file;
  const add = (rule, entry, message) => out.push({ rule, file, entry, message });

  const stem = basename(file).replace(/\.json$/, "");
  if (h.id !== stem) {
    add("harness-id-filename", undefined, `id "${h.id}" does not equal the filename stem "${stem}"`);
  }

  // --- pseudo / required roots -------------------------------------------
  if (h.pseudo === true && h.id !== "shared") {
    add("pseudo-only-shared", undefined, `only "shared" may set pseudo: true, but "${h.id}" does`);
  }
  if (h.id === "shared" && h.pseudo !== true) {
    add("pseudo-only-shared", undefined, '"shared" must set pseudo: true');
  }
  if (h.pseudo === true) {
    if (h.roots?.config)
      add("pseudo-only-shared", undefined, "a pseudo-harness must not define roots.config");
    if (h.cli) add("pseudo-only-shared", undefined, "a pseudo-harness must not define cli");
  } else if (!h.roots?.config?.user) {
    add("config-root-required", undefined, "a non-pseudo harness must define roots.config.user");
  }

  // --- chains ------------------------------------------------------------
  const checkChain = (chain, scope, entry, where) => {
    if (!Array.isArray(chain) || chain.length === 0) return;
    const last = chain[chain.length - 1];
    if (last.base === undefined || last.when !== undefined) {
      const why = last.base === undefined ? `an env candidate (${last.env})` : `when: "${last.when}"`;
      add(
        "chain-last-unconditional",
        entry,
        `${where}: the last candidate is ${why}; it must be a \`base\` with no \`when\` so the chain always resolves`,
      );
    }
    for (const loc of chain) {
      if (typeof loc.path === "string" && loc.path.split("/").includes("..")) {
        add("path-no-dotdot", entry, `${where}: path "${loc.path}" contains a ".." segment`);
      }
      if (typeof loc.base === "string" && loc.base.startsWith("root:")) {
        const name = loc.base.slice(5);
        if (!h.roots?.[name]) {
          add("root-exists", entry, `${where}: root "${name}" is not defined in roots`);
        } else if (!h.roots[name][scope]) {
          add("root-exists", entry, `${where}: root "${name}" is not defined for scope "${scope}"`);
        }
      }
    }
  };

  for (const [name, scopes] of Object.entries(h.roots ?? {})) {
    for (const [scope, chain] of Object.entries(scopes ?? {})) {
      if (scope === "project-local") {
        add("no-project-local", undefined, `roots.${name} defines the reserved scope "project-local"`);
      }
      checkChain(chain, scope, undefined, `roots.${name}.${scope}`);
    }
  }
  if (h.cli?.installPaths) checkChain(h.cli.installPaths, "user", undefined, "cli.installPaths");

  // --- roots graph -------------------------------------------------------
  const rootDeps = (name, scope) =>
    (h.roots?.[name]?.[scope] ?? [])
      .map((loc) => loc.base)
      .filter((b) => typeof b === "string" && b.startsWith("root:"))
      .map((b) => b.slice(5));
  const reportedCycles = new Set();
  const visit = (name, scope, stack) => {
    if (stack.includes(name)) {
      const cycle = [...stack.slice(stack.indexOf(name)), name];
      const key = `${scope}:${[...new Set(cycle)].sort().join(",")}`;
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key);
        add("roots-acyclic", undefined, `roots form a cycle at scope "${scope}": ${cycle.join(" -> ")}`);
      }
      return;
    }
    for (const dep of rootDeps(name, scope)) visit(dep, scope, [...stack, name]);
  };
  for (const name of Object.keys(h.roots ?? {})) for (const scope of SCOPES) visit(name, scope, []);

  // --- entries -----------------------------------------------------------
  const sourcing = (e) => {
    for (const message of sourcingProblems(e)) add("confidence-sourcing", e.id, message);
    for (const message of dateProblems(e.verified)) add("verified-date", e.id, message);
    if (e.confidence === "unverified" && !(typeof e.note === "string" && e.note.trim() !== "")) {
      add("unverified-needs-note", e.id, "an unverified entry needs a note saying what is unchecked");
    }
  };
  const seenIds = new Set();
  /** kind|scope -> labels of `install: preferred` targets */
  const preferred = new Map();
  /** kind|scope -> labels of every install target */
  const installable = new Map();
  const note = (map, kind, scope, label) => {
    const key = `${kind}|${scope}`;
    map.set(key, [...(map.get(key) ?? []), label]);
  };
  /** entries with their own location, for duplicate-path */
  const owned = [];

  for (const e of h.paths ?? []) {
    const id = e.id;
    if (seenIds.has(id)) add("entry-id-unique", id, `entry id "${id}" appears more than once`);
    seenIds.add(id);

    // Effective fields: a ref inherits kind, scope, class, shape and layout from its target.
    let eff = e;
    let target;
    let targetHarness;
    if (e.ref !== undefined) {
      const [refHarness, refId] = String(e.ref).split("#");
      targetHarness = byId.get(refHarness)?.data;
      if (!targetHarness) {
        add("ref-resolves", id, `ref "${e.ref}": no harness "${refHarness}"`);
      } else {
        target = (targetHarness.paths ?? []).find((p) => p.id === refId);
        if (!target)
          add("ref-resolves", id, `ref "${e.ref}": harness "${refHarness}" has no entry "${refId}"`);
      }
      if (target?.ref !== undefined) {
        add(
          "ref-one-hop",
          id,
          `ref "${e.ref}" points at another ref ("${target.ref}"); reference the owning entry directly`,
        );
        target = undefined;
      }
      if (!target) {
        sourcing(e);
        continue;
      }
      eff = target;
    }

    const scope = eff.scope;
    const kind = eff.kind;

    const suffix = String(id).split(".").pop();
    if (suffix !== scope) {
      const whose = e.ref !== undefined ? `its target ${e.ref} has scope` : "its scope is";
      add("id-scope-suffix", id, `id ends in ".${suffix}" but ${whose} "${scope}"`);
    }
    if (scope === "project-local") {
      add("no-project-local", id, 'scope "project-local" is reserved and may not be used in 1.x');
    }

    if (e.at) checkChain(e.at, scope, id, "at");

    if (e.ref !== undefined && e.at) {
      for (const platform of PLATFORMS) {
        const env = lintEnv(platform);
        const own = resolveChain(h, e.at, scope, env).path;
        const theirs = resolveChain(targetHarness, target.at, scope, env).path;
        if (own !== theirs) {
          add(
            "ref-equals-target",
            id,
            `on ${platform} with an empty environment, at resolves to ${own ?? "(nothing)"} but ${e.ref} resolves to ${theirs ?? "(nothing)"}`,
          );
          break;
        }
      }
    }

    sourcing(e);

    if (e.ref === undefined && e.class === "config") {
      const holdsServers = (e.sections ?? []).some((section) => section.kind === "mcp");
      if ((e.kind === "mcp" || e.kind === "settings" || holdsServers) && e.mayContainSecrets !== true) {
        add(
          "may-contain-secrets",
          id,
          "an MCP or settings file routinely carries tokens (server env and headers, env blocks); set mayContainSecrets: true so consumers redact it",
        );
      }
    }
    if (e.ref === undefined && e.class === "secret" && e.mayContainSecrets !== undefined) {
      add("may-contain-secrets", id, "a secret entry is secret outright; drop mayContainSecrets");
    }

    if (e.ref === undefined && e.kind === "credentials" && e.class !== "secret") {
      add("credentials-secret", id, `kind "credentials" requires class "secret", not "${e.class}"`);
    }
    if (eff.class === "secret") {
      if (e.install) add("secret-not-installable", id, "a secret entry must not be an install target");
      if (e.sections) add("secret-not-installable", id, "a secret entry must not declare sections");
    }

    if (e.install) {
      if (eff.shape !== "items" || !placeholders(eff.layout ?? "").includes("name")) {
        add(
          "install-shape",
          id,
          `install requires shape "items" with a {name} placeholder in the layout (shape is "${eff.shape}"${
            eff.layout ? `, layout "${eff.layout}"` : ""
          }); for a file, put install on a section`,
        );
      }
      note(installable, kind, scope, id);
      if (e.install === "preferred") note(preferred, kind, scope, id);
    }
    if (kind === "memory" && e.install) {
      add("memory-not-installable", id, "a memory entry is read out, never installed into; drop install");
    }
    for (const [i, s] of (e.sections ?? []).entries()) {
      if (!s.install) continue;
      const label = `${id} sections[${i}]`;
      if (kind === "memory" || s.kind === "memory") {
        add("memory-not-installable", id, `${label} is a memory surface and must not carry install`);
      }
      note(installable, s.kind, scope, label);
      if (s.install === "preferred") note(preferred, s.kind, scope, label);
    }

    if (e.ref !== undefined) continue;

    if (e.session && e.kind !== "transcript") {
      add("session-transcript-only", id, `session is only allowed on kind "transcript", not "${e.kind}"`);
    }

    if (typeof e.layout === "string") {
      const stripped = e.layout.replace(/\{[a-z][a-zA-Z0-9]*\}/g, "x");
      const segments = e.layout.split("/");
      if (
        /[{}]/.test(stripped) ||
        e.layout.startsWith("/") ||
        segments.some((s) => s === "" || s === "." || s === "..")
      ) {
        add(
          "layout-grammar",
          id,
          `layout "${e.layout}" is not a relative template of non-empty segments with well-formed {placeholder}s`,
        );
      }
      const inLayout = placeholders(e.layout);
      const declared = (e.keyedBy ?? []).map((k) => k.segment);
      for (const p of inLayout) {
        if (p !== "name" && !declared.includes(p)) {
          add(
            "layout-placeholders",
            id,
            `layout placeholder {${p}} is not declared in keyedBy (only {name} is implicit)`,
          );
        }
      }
      for (const seg of declared) {
        if (!inLayout.includes(seg)) {
          add(
            "layout-placeholders",
            id,
            `keyedBy segment "${seg}" is not a placeholder of layout "${e.layout}"`,
          );
        }
      }
      for (const [field, locators] of Object.entries(e.session ?? {})) {
        for (const loc of locators ?? []) {
          if (loc.from === "path" && !inLayout.includes(loc.segment)) {
            add(
              "layout-placeholders",
              id,
              `session.${field} reads path segment "${loc.segment}", which is not a placeholder of layout "${e.layout}"`,
            );
          }
        }
      }
    } else {
      for (const [field, locators] of Object.entries(e.session ?? {})) {
        for (const loc of locators ?? []) {
          if (loc.from === "path") {
            add(
              "layout-placeholders",
              id,
              `session.${field} reads path segment "${loc.segment}", but the entry has no layout`,
            );
          }
        }
      }
    }
    if (e.index !== undefined) {
      if (e.shape !== "items" || typeof e.layout !== "string") {
        add("index-layout", id, `index is only allowed on shape "items", not "${e.shape}"`);
      } else {
        const index = String(e.index);
        const stripped = index.replace(/\{[a-z][a-zA-Z0-9]*\}/g, "x");
        if (
          /[{}*]/.test(stripped) ||
          index.startsWith("/") ||
          index.split("/").some((s) => s === "" || s === "." || s === "..")
        ) {
          add(
            "index-layout",
            id,
            `index "${index}" is not a relative template of non-empty segments with well-formed {placeholder}s and no wildcard`,
          );
        }
        const inLayout = placeholders(e.layout);
        for (const p of placeholders(index)) {
          if (p === "name") {
            add("index-layout", id, `index "${index}" uses {name}; an index is one file, not one per item`);
          } else if (!inLayout.includes(p)) {
            add("index-layout", id, `index placeholder {${p}} is not a placeholder of layout "${e.layout}"`);
          }
        }
      }
    }
    if (e.frontmatter !== undefined) {
      if (e.format !== "markdown") {
        add("frontmatter-markdown", id, `frontmatter requires format "markdown", not "${e.format}"`);
      }
      for (const [name, field] of Object.entries(e.frontmatter.fields ?? {})) {
        if (field?.values !== undefined && field.type !== "string") {
          add(
            "frontmatter-markdown",
            id,
            `frontmatter field "${name}" lists values but its type is "${field.type}", not "string"`,
          );
        }
      }
    }
    if (e.database !== undefined && e.format !== "sqlite") {
      add("database-sqlite", id, `database requires format "sqlite", not "${e.format}"`);
    }

    const { columns, definitions, projectJoin } = e.database ?? {};
    if (definitions && columns) {
      for (const name of Object.values(columns).flat()) {
        if (!Object.hasOwn(definitions, name)) {
          add("database-mapping", id, `missing definition for column "${name}"`);
        }
      }
    }
    if (projectJoin) {
      const target = h.paths.find((p) => p.id === projectJoin.entry);
      if (!target?.database || target === e || target.format !== "sqlite") {
        add("database-mapping", id, `invalid project join target "${projectJoin.entry}"`);
      } else if (
        projectJoin.localColumn !== columns?.id ||
        projectJoin.targetColumn !== target.database.columns?.id ||
        projectJoin.cwd !== target.database.columns?.project
      ) {
        add("database-mapping", id, "project join must match both record IDs and the target project column");
      }
    }

    for (const k of e.keyedBy ?? []) {
      if (!encodings || !(k.encoding in encodings)) {
        add("encoding-exists", id, `keyedBy encoding "${k.encoding}" is not defined in encodings.json`);
      }
    }

    owned.push(e);
  }

  // --- one preferred per kind and scope ------------------------------------
  for (const [key, labels] of preferred) {
    if (labels.length > 1) {
      const [kind, scope] = key.split("|");
      add(
        "one-preferred",
        labels[1].split(" ")[0],
        `${labels.length} install: "preferred" targets for kind "${kind}" at scope "${scope}": ${labels.join(", ")}`,
      );
    }
  }

  // --- unsupported rows ----------------------------------------------------
  for (const row of h.unsupported ?? []) {
    for (const scope of row.scopes ?? []) {
      if (scope === "project-local") {
        add(
          "no-project-local",
          undefined,
          `unsupported row for "${row.kind}" names the reserved scope "project-local"`,
        );
      }
      for (const label of installable.get(`${row.kind}|${scope}`) ?? []) {
        add(
          "unsupported-conflict",
          label.split(" ")[0],
          `${label} is an install target for kind "${row.kind}" at scope "${scope}", which unsupported declares unavailable`,
        );
      }
    }
  }

  // --- duplicate resolved locations ----------------------------------------
  const reported = new Set();
  for (const platform of PLATFORMS) {
    const seen = new Map();
    for (const e of owned) {
      const at = resolveChain(h, e.at, e.scope, lintEnv(platform)).path;
      if (at === undefined) continue;
      const where = e.layout ? `${at}/${e.layout}` : at;
      const first = seen.get(where);
      if (first === undefined) {
        seen.set(where, e.id);
      } else if (!reported.has(`${first}|${e.id}`)) {
        reported.add(`${first}|${e.id}`);
        add("duplicate-path", e.id, `resolves to ${where} on ${platform}, the same location as "${first}"`);
      }
    }
  }

  // --- secrets inside a non-secret tree --------------------------------------
  const contained = new Set();
  for (const platform of PLATFORMS) {
    const resolved = owned
      .map((e) => ({ e, at: resolveChain(h, e.at, e.scope, lintEnv(platform)).path }))
      .filter(({ at }) => at !== undefined);
    for (const secret of resolved.filter(({ e }) => e.class === "secret")) {
      for (const outer of resolved) {
        if (outer.e === secret.e || outer.e.class === "secret") continue;
        const key = `${outer.e.id}|${secret.e.id}`;
        if (contained.has(key) || !covers(outer.e, outer.at, secret.at)) continue;
        contained.add(key);
        add(
          "secret-containment",
          outer.e.id,
          `${outer.at} (class "${outer.e.class}", shape "${outer.e.shape}") covers the secret entry "${secret.e.id}" at ${secret.at}; narrow it, or class it secret`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// I/O: loading a repo checkout, schema validation, CLI
// ---------------------------------------------------------------------------

/** Reads harnesses/*.json and encodings.json below `root`. */
export function loadSpecDir(root) {
  const dir = join(root, "harnesses");
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({
      file: `harnesses/${name}`,
      data: JSON.parse(readFileSync(join(dir, name), "utf8")),
    }));
  const encodingsPath = join(root, "encodings.json");
  const encodings = existsSync(encodingsPath) ? JSON.parse(readFileSync(encodingsPath, "utf8")) : {};
  return { files, encodings };
}

/** Validates each harness file against the v1 schema. Returns violations with rule "schema". */
export async function validateSchema(files, schemaPath) {
  const { Ajv2020 } = await import("ajv/dist/2020.js");
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
  const validate = ajv.compile(JSON.parse(readFileSync(schemaPath, "utf8")));
  const out = [];
  for (const f of files) {
    if (validate(f.data)) continue;
    for (const err of validate.errors ?? []) {
      // The if/then wrappers only repeat what the nested error already says.
      if (err.keyword === "if") continue;
      const extra = err.keyword === "additionalProperties" ? ` ("${err.params.additionalProperty}")` : "";
      out.push({
        rule: "schema",
        file: f.file,
        entry: entryAt(f.data, err.instancePath),
        message: `${err.instancePath || "/"} ${err.message}${extra}`,
      });
    }
  }
  return out;
}

function entryAt(data, instancePath) {
  const m = /^\/paths\/(\d+)/.exec(instancePath);
  return m ? data?.paths?.[Number(m[1])]?.id : undefined;
}

export function formatViolation(v) {
  return `${v.file}${v.entry ? `: ${v.entry}` : ""}: [${v.rule}] ${v.message}`;
}

/**
 * Per-harness confidence counts. The counts are informational; what fails the lint is an unverified
 * entry without a note (rule unverified-needs-note).
 */
export function confidenceReport(files) {
  return files.map((f) => {
    const counts = { documented: 0, observed: 0, unverified: 0 };
    for (const e of f.data.paths ?? []) if (e.confidence in counts) counts[e.confidence] += 1;
    return { harness: f.data.id, ...counts };
  });
}

export async function main(argv = process.argv.slice(2)) {
  const here = dirname(fileURLToPath(import.meta.url));
  let root = resolve(here, "..");
  let quiet = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) root = resolve(argv[++i]);
    else if (argv[i] === "--quiet") quiet = true;
    else {
      console.error("usage: lint-invariants.mjs [--root <repo dir>] [--quiet]");
      return 2;
    }
  }

  const spec = loadSpecDir(root);
  if (spec.files.length === 0) {
    console.error(`no harness files found in ${join(root, "harnesses")}`);
    return 1;
  }
  // The schema always comes from this checkout, so --root can point at fixtures.
  const schemaPath = resolve(here, "..", "schema", "v1", "harness.schema.json");
  const schemaViolations = await validateSchema(spec.files, schemaPath);
  // Invariants assume schema-valid input, so only lint the files that validate.
  const invalid = new Set(schemaViolations.map((v) => v.file));
  const violations = [
    ...schemaViolations,
    ...lintSpec({ files: spec.files.filter((f) => !invalid.has(f.file)), encodings: spec.encodings }),
  ];

  for (const v of violations) console.error(formatViolation(v));
  if (!quiet) {
    console.log("confidence (informational):");
    for (const row of confidenceReport(spec.files)) {
      console.log(
        `  ${row.harness.padEnd(12)} documented ${String(row.documented).padStart(3)}  observed ${String(row.observed).padStart(3)}  unverified ${String(row.unverified).padStart(3)}`,
      );
    }
  }
  if (violations.length > 0) {
    console.error(`\n${violations.length} violation(s) in ${spec.files.length} harness file(s)`);
    return 1;
  }
  if (!quiet) console.log(`ok: ${spec.files.length} harness file(s) validate and pass every invariant`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
