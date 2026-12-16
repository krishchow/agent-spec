import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  type Env,
  encode,
  type Filter,
  findSurface,
  itemPath,
  type Kind,
  loadSpec,
  parseSpec,
  relocatingVars,
  resolveCliCandidates,
  resolvePaths,
  resolveRoot,
  type Scope,
  type Spec,
  unsupportedReason,
} from "../loaders/ts/src/index.js";
import { type Json, readJson, repoRoot } from "./helpers.js";

interface Case {
  name: string;
  op: string;
  args: Json;
  env?: {
    home: string;
    projectRoot?: string;
    platform: Env["platform"];
    vars: Env["vars"];
    existing?: string[];
  };
  expect?: Json;
  expectError?: true;
  provisional?: boolean;
}
interface Group {
  group: string;
  lenient?: boolean;
  spec?: Json;
  cases: Case[];
}

const casesDir = join(repoRoot, "conformance", "cases");
const groupFiles = readdirSync(casesDir)
  .filter((name) => name.endsWith(".json"))
  .sort();
const groups: { file: string; data: Group }[] = groupFiles.map((file) => ({
  file,
  data: readJson("conformance", "cases", file),
}));

const harnessFiles = readdirSync(join(repoRoot, "harnesses"))
  .filter((name) => name.endsWith(".json"))
  .sort();

/** The repository's own data, read from the source files: what a group without `spec` runs against. */
function repoSpec(): Spec {
  const harnesses: Record<string, Json> = {};
  for (const file of harnessFiles) {
    const data = readJson("harnesses", file);
    harnesses[data.id] = data;
  }
  return parseSpec({
    specVersion: "1.0.0",
    encodings: readJson("encodings.json"),
    cliSearchDirs: readJson("cli-search.json"),
    harnesses,
  });
}

/**
 * Subset match, as conformance/README.md defines it. Returns the paths that differ.
 * - null expects null, undefined or an absent key.
 * - An array expects an array of the same length, matched element by element.
 * - An object expects an object; only the keys it states are compared.
 */
function mismatches(expected: Json, actual: Json, at = "$"): string[] {
  const show = (value: Json) => (value === undefined ? "undefined" : JSON.stringify(value));
  if (expected === null)
    return actual === null || actual === undefined ? [] : [`${at}: expected null, got ${show(actual)}`];
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${at}: expected an array, got ${show(actual)}`];
    if (actual.length !== expected.length) {
      return [`${at}: expected ${expected.length} elements, got ${actual.length}: ${show(actual)}`];
    }
    return expected.flatMap((element, index) => mismatches(element, actual[index], `${at}[${index}]`));
  }
  if (typeof expected === "object") {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) {
      return [`${at}: expected an object, got ${show(actual)}`];
    }
    return Object.keys(expected).flatMap((key) => mismatches(expected[key], actual[key], `${at}.${key}`));
  }
  return expected === actual ? [] : [`${at}: expected ${show(expected)}, got ${show(actual)}`];
}

function envOf(c: Case): Env {
  if (!c.env) throw new Error(`case "${c.name}" needs an env`);
  const env: Env = { home: c.env.home, vars: c.env.vars, platform: c.env.platform };
  if (c.env.projectRoot !== undefined) env.projectRoot = c.env.projectRoot;
  if (c.env.existing !== undefined) {
    const existing = new Set(c.env.existing);
    env.exists = (abs) => existing.has(abs);
  }
  return env;
}

function run(spec: Spec, c: Case): unknown {
  const a = c.args;
  switch (c.op) {
    case "resolveCliCandidates":
      return resolveCliCandidates(spec, a.harness, envOf(c));
    case "resolveRoot":
      return resolveRoot(spec, a.harness, a.root, a.scope as Scope, envOf(c));
    case "resolvePaths": {
      const resolved = resolvePaths(spec, a.harness, envOf(c), a.filter as Filter | undefined);
      return a.ids ? resolved.filter((p) => (a.ids as string[]).includes(p.id)) : resolved;
    }
    case "findSurface":
      return findSurface(spec, a.harness, a.kind as Kind, a.scope as Scope, envOf(c));
    case "itemPath": {
      const all = resolvePaths(spec, a.harness, envOf(c), {
        minConfidence: "unverified",
        includeDeprecated: true,
      });
      const found = all.find((p) => p.id === a.id);
      if (!found) throw new Error(`conformance runner: no resolved entry ${a.harness}#${a.id}`);
      return itemPath(found, a.values);
    }
    case "encode":
      return encode(spec, a.encoding, a.value);
    case "relocatingVars":
      return relocatingVars(spec, a.harness);
    case "unsupportedReason":
      return unsupportedReason(spec, a.harness, a.kind as Kind, a.scope as Scope);
    default:
      throw new Error(`conformance runner: unknown op ${c.op}`);
  }
}

const ajvOptions = { allErrors: true, strict: true, strictTypes: false, strictRequired: false } as const;
const errorsOf = (validate: { errors?: Json }) =>
  (validate.errors ?? []).map((e: Json) => `${e.instancePath} ${e.keyword}: ${e.message}`);

describe("conformance fixtures", () => {
  const validateGroup = new Ajv2020(ajvOptions).compile(readJson("schema", "v1", "conformance.schema.json"));
  const validateHarness = new Ajv2020(ajvOptions).compile(readJson("schema", "v1", "harness.schema.json"));

  it("exist", () => {
    expect(groups.length).toBeGreaterThan(0);
  });

  it.each(groups)("$file validates against conformance.schema.json", ({ file, data }) => {
    expect(validateGroup(data) ? [] : errorsOf(validateGroup)).toEqual([]);
    expect(`${data.group}.json`).toBe(file);
    const names = data.cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(groups.filter(({ data }) => data.spec))("$file carries a well-formed inline spec", ({ data }) => {
    for (const [id, harness] of Object.entries<Json>(data.spec.harnesses)) {
      expect(harness.id).toBe(id);
      // Synthetic harnesses must never be mistaken for a real tool's data.
      if (id !== "shared") expect(id).toMatch(/^fx-/);
      if (!data.lenient) expect(validateHarness(harness) ? [] : errorsOf(validateHarness)).toEqual([]);
    }
  });

  it("a lenient inline spec really is outside the schema", () => {
    for (const { data } of groups.filter((g) => g.data.lenient)) {
      const valid = Object.values<Json>(data.spec.harnesses).every((harness) => validateHarness(harness));
      expect(valid).toBe(false);
    }
  });
});

describe("TypeScript loader", () => {
  const shipped = repoSpec();

  for (const { file, data } of groups) {
    describe(file, () => {
      const spec = data.spec ? parseSpec(data.spec) : shipped;
      it.each(data.cases)("$name", (c) => {
        if (c.expectError) {
          expect(() => run(spec, c)).toThrow();
          return;
        }
        expect(mismatches(c.expect, run(spec, c))).toEqual([]);
      });
    });
  }

  it("is pure: resolution never consults the real environment", () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = "/from-process-env";
    try {
      const env: Env = { home: "/h/u", vars: {}, platform: "darwin" };
      expect(resolveRoot(shipped, "claude", "config", "user", env)).toBe("/h/u/.claude");
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });

  it("does not mutate the spec, and results share nothing with it", () => {
    const snapshot = JSON.stringify(shipped);
    const env: Env = { home: "/h/u", projectRoot: "/r", vars: {}, platform: "darwin" };
    const kinds: Kind[] = ["skill", "hook", "mcp", "settings", "transcript"];
    const described = { frontmatter: 0, database: 0 };
    for (const id of Object.keys(shipped.harnesses)) {
      const resolved = resolvePaths(shipped, id, env, {
        minConfidence: "unverified",
        includeDeprecated: true,
      });
      // Scribble over everything returned; the spec must not notice.
      for (const one of resolved) {
        if (one.frontmatter) described.frontmatter += 1;
        if (one.database) described.database += 1;
        one.candidates.push("scribble");
        one.globs.length = 0;
        one.origin.id = "scribble";
        for (const section of one.sections) {
          section.keyPath.push("scribble");
          section.keyPathAlternates?.push(["scribble"]);
        }
        one.sections.length = 0;
        for (const key of one.keyedBy) key.encoding = "scribble";
        one.keyedBy.pop();
        for (const locators of Object.values(one.session ?? {})) locators.length = 0;
        if (one.session) delete one.session.sessionId;
        for (const field of Object.values(one.frontmatter?.fields ?? {})) field.at.push("/scribble");
        if (one.frontmatter) one.frontmatter.fields = {};
        one.database?.columns.text.push("scribble");
        if (one.database) one.database.table = "scribble";
      }
      for (const kind of kinds) {
        for (const scope of ["user", "project", "managed"] as const) {
          for (const surface of findSurface(shipped, id, kind, scope, env)) {
            // The likely consumer line: extend the container prefix with a per-event key.
            surface.keyPath?.push("PreToolUse");
            surface.keyPathAlternates?.[0]?.push("scribble");
            surface.candidates.push("scribble");
            surface.origin.harness = "scribble";
          }
        }
      }
    }
    relocatingVars(shipped);
    expect(JSON.stringify(shipped)).toBe(snapshot);
    // The scribbling above reached a real frontmatter and a real database description.
    expect(described.frontmatter).toBeGreaterThan(0);
    expect(described.database).toBeGreaterThan(0);
  });

  it("gives every surface of one file its own arrays", () => {
    const spec = parseSpec({
      specVersion: "1.0.0",
      harnesses: {
        "fx-two": {
          id: "fx-two",
          label: "Fixture",
          paths: [
            {
              id: "settings.user",
              kind: "settings",
              scope: "user",
              class: "config",
              access: "read-write",
              at: [{ base: "home", path: "s.json" }],
              shape: "file",
              format: "json",
              sections: [
                { kind: "hook", keyPath: ["hooks"] },
                { kind: "hook", keyPath: ["legacyHooks"] },
              ],
              confidence: "unverified",
            },
          ],
        },
      },
    });
    const env: Env = { home: "/h/u", vars: {}, platform: "linux" };
    const [first, second] = findSurface(spec, "fx-two", "hook", "user", env);
    first?.candidates.push("scribble");
    first?.keyPath?.push("scribble");
    expect(second?.candidates).toEqual(["/h/u/s.json"]);
    expect(second?.keyPath).toEqual(["legacyHooks"]);
    expect(findSurface(spec, "fx-two", "hook", "user", env)[0]?.keyPath).toEqual(["hooks"]);
  });

  it("treats a filter or environment value outside the schema as unknown, never as a property name", () => {
    const env: Env = { home: "/h/u", projectRoot: "/r", vars: {}, platform: "darwin" };
    const unverified = resolvePaths(shipped, "gemini", env, { minConfidence: "unverified" }).length;
    const observed = resolvePaths(shipped, "gemini", env).length;
    expect(unverified).toBeGreaterThan(observed);
    // An unknown minimum falls back to the default, "observed".
    for (const name of ["constructor", "toString", "__proto__", "attested"]) {
      const filter = { minConfidence: name } as unknown as Filter;
      expect(resolvePaths(shipped, "gemini", env, filter).length, name).toBe(observed);
    }
    // A projectRoot that is not a non-empty string is "no project", not a TypeError.
    for (const projectRoot of [null, "", 0, undefined]) {
      const odd = { ...env, projectRoot } as unknown as Env;
      expect(resolvePaths(shipped, "claude", odd, { scope: "project" })).toEqual([]);
      expect(resolveRoot(shipped, "claude", "config", "project", odd)).toBeUndefined();
    }
    for (const home of [null, "", undefined, 7]) {
      const odd = { ...env, home } as unknown as Env;
      expect(() => resolvePaths(shipped, "claude", odd)).toThrow(/env\.home must be a non-empty string/);
      expect(() => resolveRoot(shipped, "claude", "config", "user", odd)).toThrow(/env\.home/);
      expect(() => findSurface(shipped, "claude", "skill", "user", odd)).toThrow(/env\.home/);
    }
  });
});

describe("loadSpec and parseSpec", () => {
  it("loadSpec ships every harness file and the encodings", () => {
    const spec = loadSpec();
    const fromDisk = repoSpec();
    expect(Object.keys(spec.harnesses).sort()).toEqual(Object.keys(fromDisk.harnesses).sort());
    expect(spec.harnesses).toEqual(fromDisk.harnesses);
    expect(spec.encodings).toEqual(fromDisk.encodings);
    expect(Number.parseInt(spec.specVersion, 10)).toBe(1);
  });

  it("parseSpec accepts any 1.x version and defaults encodings", () => {
    const spec = parseSpec({ specVersion: "1.42.0", harnesses: {} });
    expect(spec.encodings).toEqual({});
    expect(spec.harnesses).toEqual({});
  });

  it.each([
    ["another major", { specVersion: "2.0.0", harnesses: {} }],
    ["major zero", { specVersion: "0.9.0", harnesses: {} }],
    ["no version", { harnesses: {} }],
    ["a non-numeric version", { specVersion: "one", harnesses: {} }],
    ["no harnesses", { specVersion: "1.0.0" }],
    ["harnesses as an array", { specVersion: "1.0.0", harnesses: [] }],
    ["encodings as an array", { specVersion: "1.0.0", harnesses: {}, encodings: [] }],
    ["encodings as null", { specVersion: "1.0.0", harnesses: {}, encodings: null }],
    ["encodings as a string", { specVersion: "1.0.0", harnesses: {}, encodings: "x" }],
    ["not an object", "1.0.0"],
    ["null", null],
  ])("parseSpec refuses %s", (_name, json) => {
    expect(() => parseSpec(json)).toThrow(/agent-spec/);
  });
});
