// Parity with agentdist's generated install-location table.
//
// agentdist/docs/harnesses.md is generated from agentdist's own harness files by planning an install
// on a fictional machine. This test reads that table and requires the spec to give the same answer
// for every harness x kind x scope cell, so the spec provably reproduces today's install targets
// before agentdist switches over to it.
//
// The suite always runs. By default it reads crosscheck/agentdist-harnesses.snapshot.md, a vendored copy
// of the table whose first line names the agentdist commit it was taken from, so CI needs no agentdist
// checkout. Set AGENTDIST_HARNESSES_MD to compare against a live table instead; a path that does not
// exist is an error, never a skip. When a sibling ../agentdist checkout is present, one more test
// requires the snapshot to equal its docs/harnesses.md, so a stale snapshot is noticed locally.
//
// How a cell is compared (kind K, scope S):
//   "—"            the spec has an `unsupported` row for K at S without `use`, and no install target.
//   a location     with no `unsupported` row: the spec's preferred install surface for K at S,
//                  findSurface(...)[0] with install "preferred", rendered as the table renders it.
//                  With an `unsupported` row that says `use: U` (agentdist installs the artifact as a
//                  U instead): the spec has no install target for K, and the preferred install
//                  surface for U is the location.
// Cells that cannot be expressed that way are listed in EXCEPTIONS with the reason.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Env,
  findSurface,
  type Install,
  type Kind,
  loadSpec,
  resolvePaths,
  type Scope,
  type Surface,
  unsupportedReason,
} from "../loaders/ts/src/index.js";
import { repoRoot } from "./helpers.js";

const SNAPSHOT_PATH = join(repoRoot, "crosscheck", "agentdist-harnesses.snapshot.md");
const SIBLING_PATH = join(repoRoot, "..", "agentdist", "docs", "harnesses.md");
const TABLE_PATH = process.env.AGENTDIST_HARNESSES_MD || SNAPSHOT_PATH;
const SNAPSHOT_HEADER = /^<!-- Snapshot of agentdist docs\/harnesses\.md at commit [0-9a-f]{40} [^\n]*-->\n/;

const HOME = "~";
const PROJECT = "<project>";
// The table is generated with platform "linux", an empty environment and no filesystem.
const ENV: Env = { home: HOME, projectRoot: PROJECT, vars: {}, platform: "linux" };

const SECTIONS: { heading: string; scope: Scope }[] = [
  { heading: "## User scope", scope: "user" },
  { heading: "## Repository scope", scope: "project" },
];
const COLUMNS: Record<string, Kind> = {
  Skills: "skill",
  Subagents: "agent",
  Commands: "command",
  "MCP server": "mcp",
  Hooks: "hook",
};
const DASH = "—";

interface Exception {
  harness: string;
  kind: Kind;
  scope: Scope;
  /** The table's cell. The exception is stale, and fails, when the table no longer says this. */
  table: string;
  /** What the general rule derives from the spec. Stale, and fails, when the spec no longer says this. */
  spec: string;
  /**
   * What is asserted instead: the cell is an install surface of this kind with this `install` value.
   * Absent only where the table has "—": the spec knows a location agentdist does not install into.
   */
  instead?: { kind: Kind; install: Install };
  reason: string;
}

/**
 * EXCEPTIONS: cells where the table and the general rule disagree, each with its reason. Every row is
 * still asserted (through `instead`), and a row that stops matching a real difference fails the suite.
 */
const EXCEPTIONS: Exception[] = [
  {
    harness: "devin",
    kind: "command",
    scope: "user",
    table: "`~/.config/devin/skills`",
    spec: "`~/.agents/skills`",
    instead: { kind: "skill", install: "supported" },
    reason:
      "Not expressible. Devin has no command files, so the spec says `unsupported: command, use: skill`, and `use` names a kind, not a directory. agentdist writes a real skill to the shared ~/.agents/skills (the spec's preferred skill surface) but writes a command-turned-skill to Devin's own skills directory, which the spec lists as a `supported` skill surface. The table and the spec data are both right; the choice of directory for converted commands is agentdist policy.",
  },
  {
    harness: "devin",
    kind: "command",
    scope: "project",
    table: "`.devin/skills`",
    spec: "`.agents/skills`",
    instead: { kind: "skill", install: "supported" },
    reason:
      "Same as devin command at user scope: a command-turned-skill goes to Devin's own .devin/skills, a `supported` skill surface, not to the preferred shared .agents/skills.",
  },
  {
    harness: "zed",
    kind: "mcp",
    scope: "project",
    table: DASH,
    spec: "`.zed/settings.json` → `context_servers`",
    reason:
      "The spec is ahead. Zed starts the servers in a trusted worktree's .zed/settings.json, which was not known when agentdist's harness file was written. agentdist still writes the user's settings only.",
  },
  {
    harness: "goose",
    kind: "mcp",
    scope: "project",
    table: DASH,
    spec: "(no install surface for mcp at project scope)",
    reason:
      "Goose reads a server from a plugin directory in the repository, so the kind is not `unsupported`. The location is undocumented and starts code without asking, so the spec lists it without `install`.",
  },
];

/**
 * NOT_IN_AGENTDIST: real harnesses that agentdist does not install into, so its table has no row for
 * them. Each must be absent from the table and have no install target of any kind, scope or confidence:
 * the moment one gains an install surface, or agentdist adds a row for it, this list fails and the
 * harness has to be compared cell by cell like the rest.
 */
const NOT_IN_AGENTDIST: Record<string, string> = {
  "antigravity-cli":
    "Extraction-only file (transcripts, prompt history, knowledge store) sourced from ai-memory.",
  "command-code": "Extraction-only file (transcripts) sourced from ai-memory.",
  crush: "Extraction-only file (the project session database) sourced from ai-memory.",
  grok: "Extraction-only file (transcripts) sourced from ai-memory.",
  kimi: "Extraction-only file (transcripts) sourced from ai-memory.",
  kiro: "Extraction-only file (v2 and v3 transcripts) sourced from ai-memory.",
  omp: "Extraction-only file (transcripts) sourced from ai-memory.",
};

interface Cell {
  harness: string;
  kind: Kind;
  scope: Scope;
  text: string;
}

function parseTable(markdown: string): Cell[] {
  const cells: Cell[] = [];
  let scope: Scope | undefined;
  let kinds: Kind[] | undefined;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("## ")) {
      scope = SECTIONS.find((section) => line.startsWith(section.heading))?.scope;
      kinds = undefined;
      continue;
    }
    if (scope === undefined || !line.startsWith("|")) continue;
    const row = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (row.every((cell) => /^-+$/.test(cell))) continue;
    if (row[0] === "Harness") {
      if (row[1] !== "id") throw new Error(`unexpected table header: ${line}`);
      kinds = row.slice(2).map((label) => {
        const kind = COLUMNS[label];
        if (kind === undefined) throw new Error(`unknown table column "${label}"`);
        return kind;
      });
      continue;
    }
    if (kinds === undefined) throw new Error(`table row before its header: ${line}`);
    const harness = /^`([a-z][a-z0-9-]*)`$/.exec(row[1] ?? "")?.[1];
    if (harness === undefined || row.length !== kinds.length + 2) {
      throw new Error(`unreadable table row: ${line}`);
    }
    kinds.forEach((kind, index) => {
      cells.push({ harness, kind, scope: scope as Scope, text: row[index + 2] ?? "" });
    });
  }
  return cells;
}

/** A surface, written the way agentdist's scripts/gen-harness-table.mjs writes a cell. */
function render(surface: Surface, scope: Scope): string {
  const path =
    scope === "project" && surface.path.startsWith(`${PROJECT}/`)
      ? surface.path.slice(PROJECT.length + 1)
      : surface.path;
  if (surface.keyPath === undefined) return `\`${path}\``;
  return `\`${path}\` → \`${surface.keyPath.join(".") || "(top level)"}\``;
}

const spec = loadSpec();

function installTargets(harness: string, kind: Kind, scope: Scope): Surface[] {
  return findSurface(spec, harness, kind, scope, ENV).filter((surface) => surface.install !== undefined);
}

/** The preferred install surface, rendered; a description of what is there instead when there is none. */
function preferred(harness: string, kind: Kind, scope: Scope): string {
  const [first] = installTargets(harness, kind, scope);
  if (first === undefined) return `(no install surface for ${kind} at ${scope} scope)`;
  if (first.install !== "preferred") return `(no preferred ${kind} surface; first is ${first.install})`;
  return render(first, scope);
}

/** What the general rule in the header derives from the spec for one cell. */
function fromSpec(harness: string, kind: Kind, scope: Scope): string {
  const unsupported = unsupportedReason(spec, harness, kind, scope);
  if (unsupported === undefined) return preferred(harness, kind, scope);
  const own = installTargets(harness, kind, scope);
  if (own.length > 0) {
    return `(contradiction: ${kind} is unsupported at ${scope} scope but ${own[0]?.id} is an install target)`;
  }
  return unsupported.use === undefined ? DASH : preferred(harness, unsupported.use, scope);
}

const keyOf = (c: { harness: string; kind: Kind; scope: Scope }) => `${c.harness} ${c.kind} ${c.scope}`;

describe("agentdist parity: the vendored snapshot", () => {
  it("exists and names the agentdist commit it was taken from", () => {
    expect(existsSync(SNAPSHOT_PATH), SNAPSHOT_PATH).toBe(true);
    expect(readFileSync(SNAPSHOT_PATH, "utf8")).toMatch(SNAPSHOT_HEADER);
  });

  it.skipIf(!existsSync(SIBLING_PATH))("equals the sibling agentdist checkout's docs/harnesses.md", () => {
    const snapshot = readFileSync(SNAPSHOT_PATH, "utf8").replace(SNAPSHOT_HEADER, "");
    expect(snapshot, "refresh crosscheck/agentdist-harnesses.snapshot.md and its commit line").toBe(
      readFileSync(SIBLING_PATH, "utf8"),
    );
  });
});

describe("agentdist parity: docs/harnesses.md", () => {
  // No existence check: a missing table throws here and fails the run.
  const cells = parseTable(readFileSync(TABLE_PATH, "utf8"));
  const exceptions = new Map(EXCEPTIONS.map((exception) => [keyOf(exception), exception]));

  it("the table covers exactly the spec's real harnesses, at both scopes, for all five kinds", () => {
    const real = Object.values(spec.harnesses)
      .filter((harness) => harness.pseudo !== true && !Object.hasOwn(NOT_IN_AGENTDIST, harness.id))
      .map((harness) => harness.id)
      .sort();
    for (const { scope } of SECTIONS) {
      const rows = cells.filter((cell) => cell.scope === scope);
      expect([...new Set(rows.map((cell) => cell.harness))].sort(), `${scope} scope`).toEqual(real);
      expect(rows.length, `${scope} scope`).toBe(real.length * Object.keys(COLUMNS).length);
    }
    expect(new Set(cells.map(keyOf)).size).toBe(cells.length);
  });

  it.each(Object.keys(NOT_IN_AGENTDIST))("%s is not in the table and has no install target", (id) => {
    const harness = spec.harnesses[id];
    expect(harness, `${id} is not a harness`).toBeDefined();
    expect(harness?.pseudo).not.toBe(true);
    expect(cells.some((cell) => cell.harness === id)).toBe(false);
    const installable = resolvePaths(spec, id, ENV, {
      installable: true,
      minConfidence: "unverified",
      includeDeprecated: true,
    });
    expect(installable.map((one) => one.id)).toEqual([]);
  });

  it("every exception names a cell of the table and has a reason", () => {
    const known = new Set(cells.map(keyOf));
    expect(exceptions.size).toBe(EXCEPTIONS.length);
    for (const exception of EXCEPTIONS) {
      expect(known.has(keyOf(exception)), keyOf(exception)).toBe(true);
      expect(exception.reason.length, keyOf(exception)).toBeGreaterThan(20);
    }
  });

  it.each(cells.filter((cell) => !exceptions.has(keyOf(cell))).map((cell) => [keyOf(cell), cell] as const))(
    "%s",
    (_name, cell) => {
      expect(fromSpec(cell.harness, cell.kind, cell.scope)).toBe(cell.text);
    },
  );

  it.each(cells.filter((cell) => exceptions.has(keyOf(cell))).map((cell) => [keyOf(cell), cell] as const))(
    "EXCEPTION %s",
    (name, cell) => {
      const exception = exceptions.get(name) as Exception;
      // Still a real difference: the table and the general rule each say what the exception records.
      expect(cell.text, "the table changed; this exception is stale").toBe(exception.table);
      expect(fromSpec(cell.harness, cell.kind, cell.scope), "the spec changed; this exception is stale").toBe(
        exception.spec,
      );
      if (exception.instead === undefined) {
        expect(cell.text).toBe(DASH);
        return;
      }
      const { kind, install } = exception.instead;
      // And the cell is still a location the spec knows, of the stated kind and install value.
      const alternates = installTargets(cell.harness, kind, cell.scope)
        .filter((surface) => surface.install === install)
        .map((surface) => render(surface, cell.scope));
      expect(alternates).toContain(cell.text);
    },
  );
});
