#!/usr/bin/env node
// Generates bundle/harnesses.json from harnesses/*.json, cli-search.json and encodings.json.
//
// CLI:   node scripts/build-bundle.mjs            write the bundle
//        node scripts/build-bundle.mjs --check    exit 1 if the bundle on disk is missing or stale
// API:   buildBundle(root) -> { specVersion, encodings, harnesses }   (reads the sources, writes nothing)
//        renderBundle(bundle) -> the exact bytes of bundle/harnesses.json
//        embedProblems(root) -> why the Go embed of the bundle could drift ([] when it cannot)
//
// The bundle is committed because submodule consumers have no build step and no Node. It is a pure
// function of the sources and package.json: harnesses are keyed by id in sorted order, every harness
// and encoding is copied unchanged, and nothing time- or machine-dependent is written, so rebuilding
// from the same sources gives the same bytes. `--check` compares bytes rather than using
// `git diff --exit-code bundle/`: it also catches a stale bundle that is untracked or already staged.
//
// The Go package in bundle/bundle.go embeds this same committed file with go:embed. There is no
// second copy for Go, so a fresh bundle is a fresh embed. `--check` holds that in place: it fails if
// bundle.go stops embedding exactly harnesses.json, or if another JSON file appears in bundle/ (a
// copy that could go stale without this script noticing). See embedProblems().
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The spec major this repository authors. Loaders refuse any other major. */
export const SPEC_MAJOR = 1;
export const BUNDLE_SCHEMA_ID = "https://krishchow.github.io/agent-spec/schema/v1/bundle.schema.json";
export const BUNDLE_PATH = join("bundle", "harnesses.json");

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * The spec version is the package version once the package reaches the spec's major. Before the first
 * release (package 0.x) the bundle is stamped `<major>.0.0-dev`, the same value both loaders use when
 * they assemble a spec from the source files.
 */
export function specVersionFor(packageVersion) {
  const major = Number.parseInt(String(packageVersion), 10);
  if (major === SPEC_MAJOR) return String(packageVersion);
  if (major === 0) return `${SPEC_MAJOR}.0.0-dev`;
  throw new Error(
    `build-bundle: package version ${packageVersion} is not a ${SPEC_MAJOR}.x spec version (this script builds spec major ${SPEC_MAJOR})`,
  );
}

export function buildBundle(root = defaultRoot) {
  const dir = join(root, "harnesses");
  const harnesses = {};
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()) {
    const data = readJson(join(dir, file));
    const stem = file.slice(0, -".json".length);
    if (data === null || typeof data !== "object" || data.id !== stem) {
      throw new Error(`build-bundle: harnesses/${file} must have "id": "${stem}"`);
    }
    harnesses[stem] = data;
  }
  if (Object.keys(harnesses).length === 0) throw new Error("build-bundle: no harness files found");
  return {
    $schema: BUNDLE_SCHEMA_ID,
    specVersion: specVersionFor(readJson(join(root, "package.json")).version),
    cliSearchDirs: readJson(join(root, "cli-search.json")),
    encodings: readJson(join(root, "encodings.json")),
    harnesses,
  };
}

/**
 * Why the Go embed could drift from the generated bundle: one message per problem, none when it
 * cannot. bundle/bundle.go must have exactly one go:embed directive and it must name harnesses.json,
 * and bundle/ must hold no other JSON file.
 */
export function embedProblems(root = defaultRoot) {
  const dir = join(root, "bundle");
  const problems = [];
  const source = join(dir, "bundle.go");
  if (!existsSync(source)) {
    problems.push("bundle/bundle.go is missing: the Go package that embeds bundle/harnesses.json");
  } else {
    const directives = readFileSync(source, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("//go:embed"))
      .map((line) => line.trim());
    if (directives.length !== 1 || directives[0] !== "//go:embed harnesses.json") {
      problems.push(
        `bundle/bundle.go must have exactly one directive, "//go:embed harnesses.json" (found: ${
          directives.join("; ") || "none"
        })`,
      );
    }
  }
  const strays = existsSync(dir)
    ? readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "harnesses.json")
    : [];
  for (const name of strays.sort()) {
    problems.push(`bundle/${name}: bundle/ may hold no JSON but the generated harnesses.json`);
  }
  return problems;
}

export function renderBundle(bundle) {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

function main(argv) {
  const check = argv.includes("--check");
  const unknown = argv.filter((arg) => arg !== "--check");
  if (unknown.length > 0) {
    console.error(`usage: build-bundle.mjs [--check] (unknown argument: ${unknown.join(" ")})`);
    return 2;
  }
  const target = join(defaultRoot, BUNDLE_PATH);
  const bundle = buildBundle(defaultRoot);
  const text = renderBundle(bundle);
  const count = Object.keys(bundle.harnesses).length;
  if (check) {
    if (!existsSync(target)) {
      console.error(`${BUNDLE_PATH} is missing. Run: pnpm run bundle`);
      return 1;
    }
    if (readFileSync(target, "utf8") !== text) {
      console.error(
        `${BUNDLE_PATH} is stale: it differs from a rebuild of harnesses/*.json, cli-search.json and encodings.json. Run: pnpm run bundle`,
      );
      return 1;
    }
    const problems = embedProblems(defaultRoot);
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem);
      return 1;
    }
    console.log(`${BUNDLE_PATH} is up to date (${count} harnesses, specVersion ${bundle.specVersion})`);
    console.log(
      "bundle/bundle.go embeds that file itself (go:embed harnesses.json), so the Go copy cannot drift",
    );
    return 0;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  console.log(`wrote ${BUNDLE_PATH} (${count} harnesses, specVersion ${bundle.specVersion})`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
