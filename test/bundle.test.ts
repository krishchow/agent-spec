import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { loadSpec } from "../loaders/ts/src/index.js";
import {
  BUNDLE_SCHEMA_ID,
  buildBundle,
  embedProblems,
  renderBundle,
  specVersionFor,
} from "../scripts/build-bundle.mjs";
import { type Json, readJson, repoRoot } from "./helpers.js";

const bundlePath = join(repoRoot, "bundle", "harnesses.json");
const packageJson = readJson("package.json");

describe("bundle/harnesses.json", () => {
  it("exists and equals a rebuild of the sources, byte for byte", () => {
    expect(existsSync(bundlePath), "run: pnpm run bundle").toBe(true);
    const onDisk = readFileSync(bundlePath, "utf8");
    // toBe on 200 KB strings prints an unreadable diff; compare a boolean and name the fix.
    expect(onDisk === renderBundle(buildBundle(repoRoot)), "bundle is stale; run: pnpm run bundle").toBe(
      true,
    );
  });

  it("validates against bundle.schema.json, harness by harness", () => {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
    ajv.addSchema(readJson("schema", "v1", "harness.schema.json"));
    const schema = readJson("schema", "v1", "bundle.schema.json");
    expect(schema.$id).toBe(BUNDLE_SCHEMA_ID);
    const validate = ajv.compile(schema);
    const bundle = readJson("bundle", "harnesses.json");
    validate(bundle);
    expect((validate.errors ?? []).map((e) => `${e.instancePath} ${e.keyword}: ${e.message}`)).toEqual([]);

    for (const dir of [
      { base: "home", path: "../bin" },
      { base: "home", path: "/bin" },
      { base: "system", path: "bin" },
      { base: "home", path: "versions", versionBin: "../bin" },
      { base: "home", path: "versions/*/bin" },
    ])
      expect(validate({ ...bundle, cliSearchDirs: { darwin: [dir] } })).toBe(false);
    const broken = structuredClone(bundle);
    broken.specVersion = "2.0.0";
    broken.harnesses.claude.paths[0].kind = "not-a-kind";
    delete broken.encodings.identity;
    broken.extra = true;
    expect(validate(broken)).toBe(false);
    const failed = new Set((validate.errors ?? []).map((e) => e.instancePath));
    expect(failed.has("/specVersion")).toBe(true);
    expect(failed.has("/encodings")).toBe(true);
    expect(failed.has("")).toBe(true);
    expect([...failed].some((path) => path.startsWith("/harnesses/claude/paths/0"))).toBe(true);
  });

  it("has the documented shape: sorted harness keys that equal each harness's id", () => {
    const bundle = readJson("bundle", "harnesses.json");
    expect(Object.keys(bundle)).toEqual([
      "$schema",
      "specVersion",
      "cliSearchDirs",
      "encodings",
      "harnesses",
    ]);
    const ids = Object.keys(bundle.harnesses);
    expect(ids).toEqual([...ids].sort());
    for (const [id, harness] of Object.entries<Json>(bundle.harnesses)) expect(harness.id).toBe(id);
    expect(bundle.cliSearchDirs).toEqual(readJson("cli-search.json"));
    expect(bundle.encodings).toEqual(readJson("encodings.json"));
    expect(bundle.specVersion).toBe(specVersionFor(packageJson.version));
  });

  it("is what loadSpec() returns", () => {
    const bundle = readJson("bundle", "harnesses.json");
    const spec = loadSpec();
    expect(spec.specVersion).toBe(bundle.specVersion);
    expect(spec.harnesses).toEqual(bundle.harnesses);
    expect(spec.cliSearchDirs).toEqual(bundle.cliSearchDirs);
    expect(spec.encodings).toEqual(bundle.encodings);
  });
});

describe("the Go embed of the bundle", () => {
  it("is the committed file itself, so it cannot drift", () => {
    expect(embedProblems(repoRoot)).toEqual([]);
    const source = readFileSync(join(repoRoot, "bundle", "bundle.go"), "utf8");
    expect(source).toMatch(/^\/\/go:embed harnesses\.json\nvar JSON \[\]byte$/m);
  });

  it("is refused when it is missing, embeds something else, or a second JSON file appears", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-spec-embed-"));
    try {
      const dir = join(root, "bundle");
      mkdirSync(dir);
      writeFileSync(join(dir, "harnesses.json"), "{}\n");
      expect(embedProblems(root)).toEqual([expect.stringContaining("bundle/bundle.go is missing")]);

      const good = 'package bundle\n\nimport _ "embed"\n\n//go:embed harnesses.json\nvar JSON []byte\n';
      writeFileSync(join(dir, "bundle.go"), good);
      expect(embedProblems(root)).toEqual([]);

      for (const bad of [
        good.replace("harnesses.json", "copy.json"),
        good.replace("harnesses.json", "*.json"),
        good.replace("//go:embed harnesses.json\n", ""),
        `${good}\n//go:embed harnesses.json\nvar Again []byte\n`,
      ]) {
        writeFileSync(join(dir, "bundle.go"), bad);
        expect(embedProblems(root), bad).toEqual([expect.stringContaining("exactly one directive")]);
      }

      writeFileSync(join(dir, "bundle.go"), good);
      writeFileSync(join(dir, "copy.json"), "{}\n");
      expect(embedProblems(root)).toEqual([expect.stringContaining("bundle/copy.json")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("specVersionFor", () => {
  it("uses the package version at the spec major and a dev stamp before the first release", () => {
    expect(specVersionFor("1.4.2")).toBe("1.4.2");
    expect(specVersionFor("1.0.0-rc.1")).toBe("1.0.0-rc.1");
    expect(specVersionFor("0.0.0")).toBe("1.0.0-dev");
    expect(() => specVersionFor("2.0.0")).toThrow(/spec major 1/);
  });
});

describe("package.json", () => {
  it("exports the loader, the bundle, the sources, the schema and the encodings, and they exist", () => {
    expect(Object.keys(packageJson.exports)).toEqual(
      expect.arrayContaining([
        ".",
        "./harnesses.json",
        "./harnesses/*.json",
        "./schema.json",
        "./encodings.json",
      ]),
    );
    expect(packageJson.exports["./harnesses.json"]).toBe("./bundle/harnesses.json");
    for (const target of ["./harnesses.json", "./schema.json", "./cli-search.json", "./encodings.json"]) {
      expect(existsSync(join(repoRoot, packageJson.exports[target])), target).toBe(true);
    }
    for (const shipped of [
      "dist",
      "bundle",
      "harnesses",
      "schema",
      "cli-search.json",
      "encodings.json",
      "conformance",
    ]) {
      expect(packageJson.files, shipped).toContain(shipped);
    }
    expect(packageJson.dependencies ?? {}).toEqual({});
  });
});
