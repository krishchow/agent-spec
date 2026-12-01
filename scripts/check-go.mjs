#!/usr/bin/env node
// Usage: node scripts/check-go.mjs
//
// The Go side of `pnpm run check`: gofmt, `go vet ./...` and `go test ./...` over the module at the
// repository root (package bundle and the loader in loaders/go, with its conformance run).
//
// When there is no Go toolchain it prints a "skipped" line and exits 0, like run-if-exists.mjs does
// for a missing input: a skip is always printed, never reported as a pass. That is for contributors
// working on the data or the other loaders. Where Go must be present (CI sets REQUIRE_GO=1), a
// missing toolchain is a failure instead.
//
// Environment: GO names the go binary (default "go"). GOTOOLCHAIN=local, GOPROXY=off and GOWORK=off
// are forced, so nothing here can reach the network: the module has no dependencies, and a go.mod
// asking for a newer Go fails instead of downloading one.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const go = process.env.GO || "go";
const env = { ...process.env, GOTOOLCHAIN: "local", GOPROXY: "off", GOWORK: "off" };
const steps = "gofmt -l, go vet ./..., go test ./...";

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (result.error) {
    console.error(`failed to run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
  return capture ? result.stdout : "";
}

const probe = spawnSync(go, ["version"], { cwd: root, env, encoding: "utf8" });
if (probe.error?.code === "ENOENT") {
  if (process.env.REQUIRE_GO) {
    console.error(`the go binary "${go}" was not found and REQUIRE_GO is set (would run: ${steps})`);
    process.exit(1);
  }
  console.log(`skipped: the go binary "${go}" was not found (would run: ${steps})`);
  process.exit(0);
}
if (probe.error || probe.status !== 0) {
  console.error(`failed to run ${go} version: ${probe.error?.message ?? probe.stderr}`);
  process.exit(1);
}
console.log(probe.stdout.trim());

// gofmt has no notion of the module, so it is pointed at the package directories: `gofmt -l .` would
// walk node_modules. go.mod's `ignore` directive keeps ./... out of node_modules and dist.
const dirs = run(go, ["list", "-f", "{{.Dir}}", "./..."], true).split("\n").filter(Boolean);
if (dirs.length === 0) {
  console.error("go list ./... found no packages");
  process.exit(1);
}
const gofmt = join(run(go, ["env", "GOROOT"], true).trim(), "bin", "gofmt");
const unformatted = run(gofmt, ["-l", ...dirs], true).trim();
if (unformatted !== "") {
  console.error(`gofmt: these files need formatting (run gofmt -w on them):\n${unformatted}`);
  process.exit(1);
}
console.log(`gofmt: ${dirs.length} package directories are formatted`);
run(go, ["vet", "./..."]);
// -count=1: the conformance cases and harness files are read at run time; never reuse a cached run.
run(go, ["test", "-count=1", "./..."]);
