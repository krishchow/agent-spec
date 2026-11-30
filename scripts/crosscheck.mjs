#!/usr/bin/env node
// Cross-check of harnesses/*.json against a vendored snapshot of whit3rabbit/agent-config's
// schema/agents.json. Offline: this file never touches the network (scripts/refresh-snapshot.mjs is
// the only thing that does).
//
// Upstream is a second opinion, never a source. A disagreement is settled by reading vendor docs and
// then either correcting our data or adding a row to crosscheck/exceptions.json that explains it.
//
//   node scripts/crosscheck.mjs           report, exit 1 on any error
//   node scripts/crosscheck.mjs --json    the same result as JSON
//   node scripts/crosscheck.mjs --all     also list the comparisons that agree
//
// The CLI resolves our paths with the built TypeScript loader (dist/index.js, from `pnpm run build`).
// test/crosscheck.test.ts calls the same functions with the loader's source instead.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The surfaces upstream models, which are also kinds of ours. */
export const KINDS = ["mcp", "skill", "hook", "instruction"];
/** Our scope name for each upstream scope name. */
export const SCOPES = { global: "user", local: "project" };
export const VERDICTS = ["ours-correct", "theirs-broader", "both-valid", "unresolved"];

/**
 * How our paths are resolved for the comparison: upstream's own placeholders for home and project
 * root, no environment variables, and Linux because upstream says its canonical schema is "the Linux
 * view". No `exists` callback, so `when: "exists"` candidates are never chosen.
 */
export const ENV = { home: "~", projectRoot: "<project>", vars: {}, platform: "linux" };

const read = (...segments) => JSON.parse(readFileSync(join(repoRoot, ...segments), "utf8"));

/** The repository's data as one spec object, read from the source files. */
export function readSpec() {
  const harnesses = {};
  for (const file of readdirSync(join(repoRoot, "harnesses")).sort()) {
    if (!file.endsWith(".json")) continue;
    const data = read("harnesses", file);
    harnesses[data.id] = data;
  }
  return { specVersion: "1.0.0", encodings: read("encodings.json"), harnesses };
}

/** The three files under crosscheck/. */
export function readInputs() {
  return {
    snapshot: read("crosscheck", "agent-config.snapshot.json"),
    idMap: read("crosscheck", "id-map.json"),
    exceptions: read("crosscheck", "exceptions.json"),
  };
}

/** Upstream writes `placeholder` and `PLACEHOLDER` where an item name goes; we write `{name}`. */
export function normalizeTheirs(path) {
  return path.replace(/placeholder/gi, "{name}");
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Problems with the id map itself: every harness of ours and every upstream agent must be accounted for. */
export function checkIdMap(spec, snapshot, idMap) {
  const errors = [];
  const upstreamIds = new Set(snapshot.upstream.agents.map((agent) => agent.id));
  const mapped = idMap.map ?? {};
  const notUpstream = Object.keys(idMap.notUpstream ?? {});
  const upstreamOnly = Object.keys(idMap.upstreamOnly ?? {});
  for (const [id, harness] of Object.entries(spec.harnesses)) {
    if (harness.pseudo) continue;
    const inMap = Object.hasOwn(mapped, id);
    const excluded = notUpstream.includes(id);
    if (inMap && excluded) errors.push(`id-map: "${id}" is in both map and notUpstream`);
    if (!inMap && !excluded) errors.push(`id-map: harness "${id}" is in neither map nor notUpstream`);
  }
  for (const [id, theirs] of Object.entries(mapped)) {
    if (!Object.hasOwn(spec.harnesses, id)) errors.push(`id-map: map names "${id}", which is not a harness`);
    if (!upstreamIds.has(theirs)) {
      errors.push(`id-map: "${id}" maps to "${theirs}", which the snapshot does not have`);
    }
  }
  for (const id of notUpstream) {
    if (!Object.hasOwn(spec.harnesses, id)) errors.push(`id-map: notUpstream names "${id}", not a harness`);
  }
  const used = new Set(Object.values(mapped));
  for (const id of upstreamIds) {
    const listed = upstreamOnly.includes(id);
    if (used.has(id) && listed) errors.push(`id-map: upstream "${id}" is both mapped and in upstreamOnly`);
    if (!used.has(id) && !listed) {
      errors.push(`id-map: upstream agent "${id}" is neither mapped nor listed in upstreamOnly`);
    }
  }
  for (const id of upstreamOnly) {
    if (!upstreamIds.has(id))
      errors.push(`id-map: upstreamOnly names "${id}", which the snapshot does not have`);
  }
  return errors;
}

/**
 * One row per mapped harness, kind and scope where at least one side has a location.
 *
 * Ours is the first surface `findSurface` returns (install targets first, `preferred` before
 * `supported`), skipping deprecated ones when there is a choice; for an `items` entry the layout is
 * appended. Theirs is the scope's `config_files`, or nothing when the scope is not in the surface's
 * `supported_scopes`. The two agree when ours is one of theirs: upstream lists every file an install
 * touches (its hook surface includes instruction files), so this is membership, not equality.
 */
export function compare(spec, snapshot, idMap, loader) {
  const agents = new Map(snapshot.upstream.agents.map((agent) => [agent.id, agent]));
  const rows = [];
  for (const [harness, upstreamId] of Object.entries(idMap.map ?? {}).sort()) {
    const agent = agents.get(upstreamId);
    if (!agent || !Object.hasOwn(spec.harnesses, harness)) continue; // reported by checkIdMap
    for (const kind of KINDS) {
      const surface = agent.surfaces?.[kind];
      for (const [theirScope, scope] of Object.entries(SCOPES)) {
        const supported = (surface?.supported_scopes ?? []).includes(theirScope);
        const files = supported ? (surface?.scopes?.[theirScope]?.config_files ?? []) : [];
        const theirs = [...new Set(files.map(normalizeTheirs))].sort();

        const surfaces = loader.findSurface(spec, harness, kind, scope, ENV);
        const chosen = surfaces.find((candidate) => !candidate.deprecated) ?? surfaces[0];
        let ours = null;
        if (chosen) {
          ours = chosen.shape === "items" && chosen.layout ? `${chosen.path}/${chosen.layout}` : chosen.path;
        }
        if (ours === null && theirs.length === 0) continue;

        const row = { harness, upstream: upstreamId, kind, scope, ours, theirs };
        row.agree = ours !== null && theirs.includes(ours);
        if (chosen) {
          row.entry = `${chosen.origin.harness}#${chosen.origin.id}`;
          row.confidence = chosen.confidence;
          if (chosen.install) row.install = chosen.install;
        } else {
          const unsupported = loader.unsupportedReason(spec, harness, kind, scope);
          if (unsupported) row.unsupported = unsupported.reason;
        }
        rows.push(row);
      }
    }
  }
  return rows;
}

const keyOf = (row) => `${row.harness}/${row.kind}/${row.scope}`;

/** Check the exceptions file against the rows. `errors` non-empty means the cross-check fails. */
export function evaluate(rows, exceptions) {
  const errors = [];
  const list = Array.isArray(exceptions?.exceptions) ? exceptions.exceptions : [];
  if (!Array.isArray(exceptions?.exceptions)) errors.push("exceptions.json: needs an `exceptions` array");
  const byKey = new Map();
  for (const exception of list) {
    const key = keyOf(exception);
    if (byKey.has(key)) errors.push(`exception ${key}: listed twice`);
    byKey.set(key, exception);
    if (!VERDICTS.includes(exception.verdict)) {
      errors.push(`exception ${key}: verdict must be one of ${VERDICTS.join(", ")}`);
    }
    if (typeof exception.reason !== "string" || exception.reason.trim() === "") {
      errors.push(`exception ${key}: needs a reason`);
    }
    if (typeof exception.reviewed !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(exception.reviewed)) {
      errors.push(`exception ${key}: needs a reviewed date (YYYY-MM-DD)`);
    }
    const sources = Array.isArray(exception.sources) ? exception.sources : [];
    if (!sources.every((source) => typeof source === "string" && /^https:\/\//.test(source))) {
      errors.push(`exception ${key}: sources must be https URLs`);
    }
    // Upstream is never a source, for any verdict.
    if (sources.some((source) => /whit3rabbit\/agent-config/.test(String(source)))) {
      errors.push(`exception ${key}: upstream itself cannot be a source`);
    }
    if (exception.verdict !== "unresolved" && sources.length === 0) {
      errors.push(`exception ${key}: verdict ${exception.verdict} needs at least one vendor source`);
    }
  }

  const disagreements = rows.filter((row) => !row.agree);
  const seen = new Set();
  const explained = [];
  for (const row of disagreements) {
    const key = keyOf(row);
    seen.add(key);
    const exception = byKey.get(key);
    if (!exception) {
      errors.push(
        `unexplained disagreement ${key}: ours ${row.ours ?? "(none)"}, theirs ${
          row.theirs.length > 0 ? row.theirs.join(", ") : "(none)"
        }`,
      );
      continue;
    }
    const oursMatch = (exception.ours ?? null) === row.ours;
    const theirsMatch = Array.isArray(exception.theirs) && sameList([...exception.theirs].sort(), row.theirs);
    if (!oursMatch || !theirsMatch) {
      errors.push(
        `stale exception ${key}: it records ours ${JSON.stringify(exception.ours ?? null)} and theirs ${JSON.stringify(
          exception.theirs ?? null,
        )}, but the difference is now ours ${JSON.stringify(row.ours)} and theirs ${JSON.stringify(row.theirs)}; review it again`,
      );
      continue;
    }
    explained.push({ ...row, verdict: exception.verdict, reason: exception.reason });
  }
  for (const key of byKey.keys()) {
    if (!seen.has(key))
      errors.push(`stale exception ${key}: there is no such disagreement any more; remove it`);
  }

  const counts = Object.fromEntries(VERDICTS.map((verdict) => [verdict, 0]));
  for (const row of explained) counts[row.verdict] = (counts[row.verdict] ?? 0) + 1;
  return {
    errors,
    explained,
    unresolved: explained.filter((row) => row.verdict === "unresolved"),
    counts,
    compared: rows.length,
    agreed: rows.length - disagreements.length,
    disagreed: disagreements.length,
  };
}

/** The whole job. `loader` is the TypeScript loader's API (`findSurface`, `unsupportedReason`). */
export function runCrosscheck(loader, inputs = readInputs(), spec = readSpec()) {
  const idMapErrors = checkIdMap(spec, inputs.snapshot, inputs.idMap);
  const rows = compare(spec, inputs.snapshot, inputs.idMap, loader);
  const result = evaluate(rows, inputs.exceptions);
  return { ...result, errors: [...idMapErrors, ...result.errors], rows, source: inputs.snapshot._source };
}

export function formatReport(result, { all = false } = {}) {
  const lines = [];
  const source = result.source ?? {};
  lines.push(
    `agent-config cross-check against snapshot ${source.commit ?? "(commit unknown)"} fetched ${source.fetched ?? "?"}`,
  );
  lines.push(
    `${result.compared} comparisons: ${result.agreed} agree, ${result.disagreed} disagree ` +
      `(${VERDICTS.map((verdict) => `${result.counts[verdict]} ${verdict}`).join(", ")})`,
  );
  if (all) {
    lines.push("", "Agreements:");
    for (const row of result.rows.filter((candidate) => candidate.agree)) {
      lines.push(`  ${keyOf(row)}: ${row.ours}`);
    }
  }
  if (result.explained.length > 0) lines.push("", "Explained disagreements:");
  for (const row of result.explained) {
    lines.push(`  [${row.verdict}] ${keyOf(row)}`);
    lines.push(`      ours:   ${row.ours ?? "(none)"}${row.confidence ? ` (${row.confidence})` : ""}`);
    lines.push(`      theirs: ${row.theirs.length > 0 ? row.theirs.join(", ") : "(none)"}`);
  }
  if (result.unresolved.length > 0) {
    lines.push("", `${result.unresolved.length} unresolved disagreement(s) still need a vendor source.`);
  }
  if (result.errors.length > 0) {
    lines.push("", "Errors:");
    for (const error of result.errors) lines.push(`  ${error}`);
  }
  return lines.join("\n");
}

async function main(argv) {
  const built = join(repoRoot, "dist", "index.js");
  if (!existsSync(built)) {
    console.error("crosscheck: dist/index.js is missing; run `pnpm run build` first");
    return 2;
  }
  const loader = await import(pathToFileURL(built).href);
  const result = runCrosscheck(loader);
  if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else console.log(formatReport(result, { all: argv.includes("--all") }));
  return result.errors.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
