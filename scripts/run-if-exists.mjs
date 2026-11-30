#!/usr/bin/env node
// Usage: node scripts/run-if-exists.mjs <path> -- <command> [args...]
//
// Runs the command only when <path> exists, and exits with its status. When
// the path is missing it prints a "skipped" line and exits 0. This lets
// `pnpm run check` wire up later pipeline stages (loader build, Python
// conformance, bundle freshness) before their inputs have been written,
// without ever reporting a stage as passed: a skip is always printed.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep !== 1 || argv.length < 3) {
  console.error("usage: run-if-exists.mjs <path> -- <command> [args...]");
  process.exit(2);
}
const [path] = argv;
const [command, ...args] = argv.slice(sep + 1);

if (!existsSync(path)) {
  console.log(`skipped: ${path} does not exist yet (would run: ${[command, ...args].join(" ")})`);
  process.exit(0);
}
const result = spawnSync(command, args, { stdio: "inherit" });
if (result.error) {
  console.error(`failed to run ${command}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
