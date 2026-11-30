#!/usr/bin/env node
// Refresh crosscheck/agent-config.snapshot.json from whit3rabbit/agent-config. This is the only
// script in the repository that uses the network; CI's `check` job never runs it. It is run by
// .github/workflows/upstream-watch.yml and by hand.
//
//   node scripts/refresh-snapshot.mjs                 fetch; rewrite the snapshot if upstream changed
//   node scripts/refresh-snapshot.mjs --check         fetch; exit 1 if upstream changed, write nothing
//   node scripts/refresh-snapshot.mjs --from-file F [--commit SHA]
//                                                     use bytes already on disk instead of fetching
//
// The snapshot is `{ _source, upstream }`: `upstream` is the fetched document unmodified, `_source`
// records where and when it came from and the sha256 of the fetched bytes. Whether upstream changed
// is decided by that hash, so an unchanged upstream never rewrites the file.
//
// Everything fetched is data. Nothing in it is executed or treated as an instruction.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const snapshotPath = join(repoRoot, "crosscheck", "agent-config.snapshot.json");
const REPO = "whit3rabbit/agent-config";
const FILE = "schema/agents.json";
const REF = "main";
const USER_AGENT = "agent-spec-refresh-snapshot";

function option(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

async function get(url, headers = {}) {
  const response = await fetch(url, { headers: { "user-agent": USER_AGENT, ...headers } });
  if (!response.ok) throw new Error(`GET ${url}: ${response.status} ${response.statusText}`);
  return response;
}

/** The commit `main` points at, or undefined when the API cannot be reached (rate limit, outage). */
async function headCommit() {
  const headers = { accept: "application/vnd.github.sha" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  try {
    const sha = (
      await (await get(`https://api.github.com/repos/${REPO}/commits/${REF}`, headers)).text()
    ).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  } catch (error) {
    console.error(`refresh-snapshot: could not read the upstream commit (${error.message}); recording none`);
    return undefined;
  }
}

function validate(document) {
  if (typeof document !== "object" || document === null || !Array.isArray(document.agents)) {
    throw new Error("upstream document has no `agents` array; its shape has changed");
  }
  for (const agent of document.agents) {
    if (typeof agent?.id !== "string" || typeof agent.surfaces !== "object" || agent.surfaces === null) {
      throw new Error("an upstream agent has no `id` or `surfaces`; its shape has changed");
    }
  }
}

async function main(argv) {
  const check = argv.includes("--check");
  const fromFile = option(argv, "--from-file");
  let bytes;
  let commit = option(argv, "--commit");
  if (fromFile) {
    bytes = readFileSync(fromFile);
  } else {
    // Pin the commit first and fetch the file at that commit, so the two always belong together.
    commit ??= await headCommit();
    const url = `https://raw.githubusercontent.com/${REPO}/${commit ?? REF}/${FILE}`;
    bytes = Buffer.from(await (await get(url)).arrayBuffer());
  }
  if (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit))
    throw new Error("--commit must be a 40-hex sha");

  const upstream = JSON.parse(bytes.toString("utf8"));
  validate(upstream);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const previous = existsSync(snapshotPath) ? JSON.parse(readFileSync(snapshotPath, "utf8")) : undefined;
  const changed = previous?._source?.sha256 !== sha256;

  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
  if (!changed) {
    console.log(`refresh-snapshot: upstream is unchanged (sha256 ${sha256.slice(0, 12)})`);
    return 0;
  }
  if (check) {
    console.log(
      `refresh-snapshot: upstream changed (${previous?._source?.commit ?? "?"} -> ${commit ?? "?"})`,
    );
    return 1;
  }
  const snapshot = {
    _source: {
      repo: `https://github.com/${REPO}`,
      path: FILE,
      ref: REF,
      commit: commit ?? null,
      url: `https://raw.githubusercontent.com/${REPO}/${REF}/${FILE}`,
      fetched: new Date().toISOString().slice(0, 10),
      sha256,
      note: "Vendored by scripts/refresh-snapshot.mjs. `upstream` is the fetched document unmodified. Do not edit by hand. It is a second opinion to compare against, never a source for our data.",
    },
    upstream,
  };
  writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(
    `refresh-snapshot: wrote the snapshot at ${commit ?? "(commit unknown)"}, ` +
      `${upstream.agents.length} agents, crate ${upstream.crate_version ?? "?"}`,
  );
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`refresh-snapshot: ${error.message}`);
  process.exitCode = 2;
}
