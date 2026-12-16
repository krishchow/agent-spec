import { posix } from "node:path";
import type {
  Entry,
  EntryRef,
  Env,
  Filter,
  Harness,
  Kind,
  Loc,
  PathEntry,
  RefEntry,
  ResolvedPath,
  Scope,
  Section,
  Spec,
  Surface,
} from "./types.js";

// Closed sets of the v1 schema. An entry using a value outside them comes from a newer minor version
// of the spec and is skipped, never an error.
const KINDS: ReadonlySet<string> = new Set([
  "instruction",
  "rule",
  "skill",
  "agent",
  "command",
  "output-style",
  "hook",
  "script",
  "mcp",
  "settings",
  "policy",
  "plugin",
  "transcript",
  "history",
  "log",
  "memory",
  "state",
  "credentials",
  "cache",
]);
const SCOPES: ReadonlySet<string> = new Set(["user", "project", "managed", "project-local"]);
const SHAPES: ReadonlySet<string> = new Set(["file", "dir", "items"]);
const CLASSES: ReadonlySet<string> = new Set(["authored", "accumulated", "config", "cache", "secret"]);
const XDG: Readonly<Record<string, readonly [variable: string, fallback: string]>> = {
  "xdg-config": ["XDG_CONFIG_HOME", ".config"],
  "xdg-data": ["XDG_DATA_HOME", ".local/share"],
  "xdg-state": ["XDG_STATE_HOME", ".local/state"],
  "xdg-cache": ["XDG_CACHE_HOME", ".cache"],
};
// Looked up with caller and data strings, so they are Maps: a plain object would also answer for
// "constructor", "toString" and the rest of Object.prototype.
const CONFIDENCE_RANK: ReadonlyMap<string, number> = new Map([
  ["unverified", 0],
  ["observed", 1],
  ["documented", 2],
]);
const INSTALL_RANK: ReadonlyMap<string, number> = new Map([
  ["preferred", 0],
  ["supported", 1],
]);
const OBSERVED_RANK = 1;
// An install value this loader does not know (a newer minor version) sorts after the known ones.
const NO_INSTALL_RANK = 2;
const PLACEHOLDER = /\{([^{}]*)\}/g;

/** An environment value is usable only if it is set, non-empty and absolute. */
function absolute(value: string | undefined): value is string {
  return typeof value === "string" && value.startsWith("/");
}

/** Join, normalize, and drop any trailing slash. No symlink resolution. */
function normalize(path: string): string {
  const normal = posix.normalize(path);
  return normal.length > 1 && normal.endsWith("/") ? normal.slice(0, -1) : normal;
}

function knownBase(base: string | undefined): boolean {
  if (base === undefined) return false;
  return (
    base === "home" ||
    base === "project" ||
    base === "system" ||
    Object.hasOwn(XDG, base) ||
    base.startsWith("root:")
  );
}

function wellFormed(chain: readonly Loc[] | undefined): chain is readonly Loc[] {
  return Array.isArray(chain) && chain.every((loc) => loc.env !== undefined || knownBase(loc.base));
}

function harnessOf(spec: Spec, id: string): Harness {
  const harness = Object.hasOwn(spec.harnesses, id) ? spec.harnesses[id] : undefined;
  if (!harness) throw new Error(`agent-spec: unknown harness "${id}"`);
  return harness;
}

function rootChain(harness: Harness, name: string, scope: Scope): readonly Loc[] | undefined {
  const roots = harness.roots;
  if (!roots || !Object.hasOwn(roots, name)) return undefined;
  const scopes = roots[name];
  return scopes && Object.hasOwn(scopes, scope) ? scopes[scope] : undefined;
}

/**
 * `home` must be a non-empty string: every user-scope path is built on it, so there is nothing sensible
 * to return without one. It is used as given. Pass an absolute path to get absolute results; a symbolic
 * value such as "~" is carried through unchanged.
 */
function checkEnv(env: Env): void {
  if (typeof env !== "object" || env === null || typeof env.home !== "string" || env.home === "") {
    throw new Error("agent-spec: env.home must be a non-empty string");
  }
}

/** A project root that is absent, null, empty or not a string means "no project". */
function projectRootOf(env: Env): string | undefined {
  const root: unknown = env.projectRoot;
  return typeof root === "string" && root !== "" ? root : undefined;
}

interface Resolution {
  path: string | undefined;
  candidates: string[];
}

function resolveChain(
  harness: Harness,
  chain: readonly Loc[] | undefined,
  scope: Scope,
  env: Env,
  seen: readonly string[],
): Resolution {
  const candidates: string[] = [];
  let path: string | undefined;
  if (!wellFormed(chain)) return { path, candidates };
  for (const loc of chain) {
    if (loc.os && !loc.os.includes(env.platform)) continue;
    let base: string | undefined;
    if (loc.env !== undefined) {
      const value = env.vars[loc.env];
      if (absolute(value)) base = value;
    } else if (loc.base === "home") {
      base = env.home;
    } else if (loc.base === "project") {
      base = projectRootOf(env);
    } else if (loc.base === "system") {
      base = "/";
    } else if (loc.base !== undefined && Object.hasOwn(XDG, loc.base)) {
      const [variable, fallback] = XDG[loc.base] as readonly [string, string];
      const value = env.vars[variable];
      base = absolute(value) ? value : posix.join(env.home, fallback);
    } else if (loc.base?.startsWith("root:")) {
      const name = loc.base.slice("root:".length);
      const key = `${name}@${scope}`;
      if (seen.includes(key)) throw new Error(`agent-spec: root cycle in "${harness.id}" at ${key}`);
      base = resolveChain(harness, rootChain(harness, name, scope), scope, env, [...seen, key]).path;
    }
    if (base === undefined) continue;
    const candidate = normalize(loc.path ? posix.join(base, loc.path) : base);
    if (!candidates.includes(candidate)) candidates.push(candidate);
    if (path !== undefined) continue;
    // A condition this loader does not know (a newer minor version) is never taken as met: the
    // candidate stays listed, and the chain falls through to its unconditional last candidate.
    if (loc.when !== undefined && !(loc.when === "exists" && env.exists?.(candidate))) continue;
    path = candidate;
  }
  return { path, candidates };
}

function isRef(entry: Entry): entry is RefEntry {
  return typeof (entry as RefEntry).ref === "string";
}

function globsOf(path: string, def: PathEntry): string[] {
  if (def.shape === "file") return [path];
  if (def.shape === "dir") return [posix.join(path, "**")];
  const prefix = def.nested ? "**/" : "";
  const item = (def.layout ?? "").replace(PLACEHOLDER, "*");
  const globs = [posix.join(path, prefix + item)];
  if (def.bundle) {
    const dir = posix.dirname(item);
    if (dir !== ".") globs.push(posix.join(path, prefix + dir, "**"));
  }
  return globs;
}

/** Resolve one entry, or undefined when it does not apply in this environment or is not understood. */
function resolveEntry(spec: Spec, harness: Harness, entry: Entry, env: Env): ResolvedPath | undefined {
  let def: PathEntry;
  let origin: EntryRef;
  let sections: Section[];
  // Chains in the order they are tried, each with the harness whose roots it is evaluated in.
  const chains: [Harness, readonly Loc[]][] = [];
  if (isRef(entry)) {
    const [targetHarness = "", targetId = ""] = entry.ref.split("#");
    const owner = Object.hasOwn(spec.harnesses, targetHarness) ? spec.harnesses[targetHarness] : undefined;
    const target = owner?.paths.find((candidate) => candidate.id === targetId);
    // Ref chains are one hop: a ref whose target is missing or is itself a ref is skipped.
    if (!owner || !target || isRef(target)) return undefined;
    def = target;
    origin = { harness: targetHarness, id: targetId };
    // The owner's install preference is not this harness's: a ref carries its own `install`.
    sections = (target.sections ?? []).map(({ install: _install, ...section }) => structuredClone(section));
    if (entry.at) chains.push([harness, entry.at]);
    chains.push([owner, target.at]);
  } else {
    def = entry;
    origin = { harness: harness.id, id: entry.id };
    sections = structuredClone(entry.sections ?? []);
    chains.push([harness, entry.at]);
  }
  if (!KINDS.has(def.kind) || !SCOPES.has(def.scope) || !SHAPES.has(def.shape)) return undefined;
  if (def.shape === "items" && !def.layout) return undefined;
  if (!chains.every(([, chain]) => wellFormed(chain))) return undefined;

  let resolution: Resolution | undefined;
  for (const [owner, chain] of chains) {
    const attempt = resolveChain(owner, chain, def.scope, env, []);
    if (attempt.path !== undefined) {
      resolution = attempt;
      break;
    }
  }
  if (resolution?.path === undefined) return undefined;

  const resolved: ResolvedPath = {
    harness: harness.id,
    id: entry.id,
    origin,
    kind: def.kind,
    scope: def.scope,
    class: CLASSES.has(def.class) ? def.class : "secret",
    access: entry.access,
    shape: def.shape,
    format: def.format,
    path: resolution.path,
    candidates: resolution.candidates,
    globs: globsOf(resolution.path, def),
    sections,
    keyedBy: structuredClone(def.keyedBy ?? []),
    confidence: entry.confidence,
    deprecated: entry.deprecated === true,
  };
  if (def.nativeName !== undefined) resolved.nativeName = def.nativeName;
  if (def.layout !== undefined) resolved.layout = def.layout;
  if (def.bundle !== undefined) resolved.bundle = def.bundle;
  if (def.nested !== undefined) resolved.nested = def.nested;
  if (entry.install !== undefined) resolved.install = entry.install;
  if (def.session !== undefined) resolved.session = structuredClone(def.session);
  // Descriptive fields for whoever reads the files: passed through, never interpreted here.
  if (def.index !== undefined) resolved.index = def.index;
  if (def.frontmatter !== undefined) resolved.frontmatter = structuredClone(def.frontmatter);
  if (def.database !== undefined) resolved.database = structuredClone(def.database);
  if (def.mayContainSecrets === true) resolved.mayContainSecrets = true;
  return resolved;
}

function resolveAll(spec: Spec, harnessId: string, env: Env): ResolvedPath[] {
  const harness = harnessOf(spec, harnessId);
  checkEnv(env);
  const resolved: ResolvedPath[] = [];
  for (const entry of harness.paths) {
    const one = resolveEntry(spec, harness, entry, env);
    if (one) resolved.push(one);
  }
  return resolved;
}

function matches<T>(wanted: T | T[] | undefined, actual: T): boolean {
  if (wanted === undefined) return true;
  return Array.isArray(wanted) ? wanted.includes(actual) : wanted === actual;
}

/**
 * The chosen path of a named root at a scope, or undefined when the harness has no such root at that
 * scope or no candidate applies (for example a project root without `env.projectRoot`).
 */
export function resolveRoot(
  spec: Spec,
  harness: string,
  root: string,
  scope: Scope,
  env: Env,
): string | undefined {
  const owner = harnessOf(spec, harness);
  checkEnv(env);
  return resolveChain(owner, rootChain(owner, root, scope), scope, env, [`${root}@${scope}`]).path;
}

/**
 * Every location of a harness that applies in `env` and passes `filter`, in file order. Entries that
 * cannot be resolved (a project entry without `env.projectRoot`, an entry from a newer spec version)
 * are omitted, never an error.
 */
export function resolvePaths(spec: Spec, harness: string, env: Env, filter: Filter = {}): ResolvedPath[] {
  const minimum = CONFIDENCE_RANK.get(filter.minConfidence ?? "observed") ?? OBSERVED_RANK;
  return resolveAll(spec, harness, env).filter((p) => {
    if (!matches(filter.scope, p.scope)) return false;
    if (!matches(filter.kind, p.kind)) return false;
    if (!matches(filter.class, p.class)) return false;
    if (!matches(filter.access, p.access)) return false;
    if (filter.installable !== undefined) {
      const installable = p.install !== undefined || p.sections.some((s) => s.install !== undefined);
      if (installable !== filter.installable) return false;
    }
    if ((CONFIDENCE_RANK.get(p.confidence) ?? 0) < minimum) return false;
    if (p.deprecated && filter.includeDeprecated !== true) return false;
    return true;
  });
}

/**
 * Where one kind lives at one scope: every section of that kind, plus every entry of that kind that
 * has no section of that kind (a `settings` file whose sections are `mcp` and `hook` is still the
 * settings surface; a `hook` file with a `hook` section is listed once, through the section). No
 * confidence or deprecation filter is applied; each surface carries both. Install targets come first
 * (`preferred`, then `supported`, then everything else), otherwise file order.
 */
export function findSurface(spec: Spec, harness: string, kind: Kind, scope: Scope, env: Env): Surface[] {
  const surfaces: Surface[] = [];
  for (const p of resolveAll(spec, harness, env)) {
    if (p.scope !== scope) continue;
    // Every surface gets its own arrays: a caller may extend `keyPath` or `candidates` in place.
    const base = (): Surface => ({
      harness: p.harness,
      id: p.id,
      origin: { ...p.origin },
      shape: p.shape,
      path: p.path,
      candidates: [...p.candidates],
      format: p.format,
      confidence: p.confidence,
      deprecated: p.deprecated,
    });
    let inSection = false;
    for (const section of p.sections) {
      if (section.kind !== kind) continue;
      inSection = true;
      const surface: Surface = { ...base(), keyPath: [...section.keyPath] };
      if (section.keyPathAlternates !== undefined) {
        surface.keyPathAlternates = section.keyPathAlternates.map((alternate) => [...alternate]);
      }
      if (section.install !== undefined) surface.install = section.install;
      surfaces.push(surface);
    }
    if (!inSection && p.kind === kind) {
      const surface = base();
      if (p.layout !== undefined) surface.layout = p.layout;
      if (p.bundle !== undefined) surface.bundle = p.bundle;
      if (p.nested !== undefined) surface.nested = p.nested;
      if (p.install !== undefined) surface.install = p.install;
      surfaces.push(surface);
    }
  }
  const rank = (s: Surface): number =>
    s.install === undefined ? NO_INSTALL_RANK : (INSTALL_RANK.get(s.install) ?? NO_INSTALL_RANK);
  return surfaces
    .map((surface, index) => ({ surface, index }))
    .sort((a, b) => rank(a.surface) - rank(b.surface) || a.index - b.index)
    .map(({ surface }) => surface);
}

/**
 * The path of one item of an `items` entry: `path/layout` with every `{placeholder}` substituted.
 * For a bundle this is the marker file; the item is its directory. Values are used as given (apply
 * `encode` first where `keyedBy` names an encoding). Throws when the entry is not `items`, the layout
 * has a `*` wildcard, a placeholder has no value, or a value is not a single path segment.
 */
export function itemPath(p: ResolvedPath, values: Record<string, string>): string {
  if (p.shape !== "items" || !p.layout) {
    throw new Error(`agent-spec: ${p.harness}#${p.id} is not an items entry`);
  }
  if (p.layout.includes("*")) {
    throw new Error(`agent-spec: layout "${p.layout}" of ${p.harness}#${p.id} has a wildcard`);
  }
  const relative = p.layout.replace(PLACEHOLDER, (_match, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (typeof value !== "string") {
      throw new Error(`agent-spec: no value for {${name}} in layout "${p.layout}"`);
    }
    if (value === "" || value === "." || value === ".." || value.includes("/") || value.includes("\0")) {
      throw new Error(`agent-spec: value for {${name}} must be a single path segment`);
    }
    return value;
  });
  return posix.join(p.path, relative);
}

function chainVars(
  harness: Harness,
  chain: readonly Loc[] | undefined,
  scope: Scope | undefined,
  out: Set<string>,
) {
  for (const loc of chain ?? []) {
    if (loc.env !== undefined) out.add(loc.env);
    // Follow roots only where a scope is known (a ref target's chain); a harness's own roots are
    // all collected directly.
    if (scope !== undefined && loc.base?.startsWith("root:")) {
      rootVars(harness, loc.base.slice("root:".length), scope, out, []);
    }
  }
}

function rootVars(harness: Harness, name: string, scope: Scope, out: Set<string>, seen: readonly string[]) {
  if (seen.includes(name)) return;
  for (const loc of rootChain(harness, name, scope) ?? []) {
    if (loc.env !== undefined) out.add(loc.env);
    if (loc.base?.startsWith("root:")) {
      rootVars(harness, loc.base.slice("root:".length), scope, out, [...seen, name]);
    }
  }
}

/**
 * Every variable named by an `env` candidate that can move a harness's locations, sorted. Covers the
 * harness's roots, entries and `cli.installPaths`, and for a ref entry without its own `at`, the
 * target's chain and the roots it goes through. The XDG_*_HOME variables behind the `xdg-*` bases
 * are not included. Without `harness`, the union over all harnesses.
 */
export function relocatingVars(spec: Spec, harness?: string): string[] {
  const out = new Set<string>();
  const ids = harness === undefined ? Object.keys(spec.harnesses) : [harness];
  for (const id of ids) {
    const h = harnessOf(spec, id);
    for (const scopes of Object.values(h.roots ?? {})) {
      for (const chain of Object.values(scopes ?? {})) chainVars(h, chain, undefined, out);
    }
    chainVars(h, h.cli?.installPaths, undefined, out);
    for (const entry of h.paths) {
      if (entry.at) {
        chainVars(h, entry.at, undefined, out);
        continue;
      }
      if (!isRef(entry)) continue;
      const [targetHarness = "", targetId = ""] = entry.ref.split("#");
      const owner = Object.hasOwn(spec.harnesses, targetHarness) ? spec.harnesses[targetHarness] : undefined;
      const target = owner?.paths.find((candidate) => candidate.id === targetId);
      if (owner && target && !isRef(target)) chainVars(owner, target.at, target.scope, out);
    }
  }
  return [...out].sort();
}

/** Why a harness has no location for a kind at a scope, or undefined when it does not say so. */
export function unsupportedReason(
  spec: Spec,
  harness: string,
  kind: Kind,
  scope: Scope,
): { reason: string; use?: Kind } | undefined {
  const row = (harnessOf(spec, harness).unsupported ?? []).find(
    (candidate) => candidate.kind === kind && candidate.scopes.includes(scope),
  );
  if (!row) return undefined;
  return row.use === undefined ? { reason: row.reason } : { reason: row.reason, use: row.use };
}

/** Every executable candidate, without probing or selecting one. When versionSuffix
 * is present, append it under each immediate child directory of path. */
export function resolveCliCandidates(
  spec: Spec,
  harness: string,
  env: Env,
): { path: string; versionSuffix?: string }[] {
  const owner = harnessOf(spec, harness);
  checkEnv(env);
  const { exists: _exists, ...inputs } = env;
  const direct = resolveChain(owner, owner.cli?.installPaths, "user", inputs, []);
  const out: { path: string; versionSuffix?: string }[] = direct.candidates.map((path) => ({ path }));
  const dirs = spec.cliSearchDirs;
  if (!dirs || !Object.hasOwn(dirs, env.platform)) return out;
  for (const dir of dirs[env.platform] ?? []) {
    if (dir.base !== "home" && dir.base !== "system") continue;
    const base = dir.base === "home" ? posix.join(env.home, dir.path) : dir.path;
    for (const name of owner.cli?.names ?? []) {
      const candidate = dir.versionBin
        ? { path: base, versionSuffix: posix.join(dir.versionBin, name) }
        : { path: posix.join(base, name) };
      if (!out.some((x) => x.path === candidate.path && x.versionSuffix === candidate.versionSuffix))
        out.push(candidate);
    }
  }
  return out;
}
