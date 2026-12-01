import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { ALL_HARNESSES, CORE_HARNESSES, entry, fixture, type Json, readJson, SCHEMA_ID } from "./helpers.js";

const schema = readJson("schema", "v1", "harness.schema.json");
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
const validate = ajv.compile(schema);

function errorsFor(data: Json): string[] {
  if (validate(data)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath} ${e.keyword}: ${e.message}`);
}

/** The valid demo harness from the shared fixture. */
function demo(): Json {
  return fixture().files[1]?.data;
}
function shared(): Json {
  return fixture().files[0]?.data;
}

describe("harness.schema.json", () => {
  it("is a 2020-12 schema with the agreed $id", () => {
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe(SCHEMA_ID);
  });

  it("closes every object it defines with additionalProperties: false", () => {
    const open: string[] = [];
    const walk = (node: Json, path: string) => {
      if (node === null || typeof node !== "object") return;
      // Objects that only wrap an if/then/else dispatch are closed by their branches.
      const dispatches = node.then?.$ref !== undefined && (node.else?.$ref !== undefined || node.if);
      const mapsNames = node.propertyNames !== undefined;
      if (
        node.type === "object" &&
        node.properties &&
        node.additionalProperties !== false &&
        !dispatches &&
        !mapsNames
      ) {
        open.push(path);
      }
      for (const [key, value] of Object.entries(node)) walk(value, `${path}/${key}`);
    };
    walk(schema, "#");
    expect(open).toEqual([]);
  });

  it("covers the core harnesses", () => {
    for (const id of CORE_HARNESSES) expect(ALL_HARNESSES).toContain(id);
  });

  it.each(ALL_HARNESSES)("harnesses/%s.json validates", (id) => {
    expect(errorsFor(readJson("harnesses", `${id}.json`))).toEqual([]);
  });

  it("accepts the hand-written valid samples", () => {
    expect(errorsFor(demo())).toEqual([]);
    expect(errorsFor(shared())).toEqual([]);
  });

  it("accepts every construct from the design's location table", () => {
    const d = demo();
    d.roots = {
      home: { user: [{ env: "GEMINI_CLI_HOME" }, { base: "home" }] },
      config: {
        user: [{ base: "root:home", path: ".gemini" }],
        project: [{ base: "project", path: ".github" }],
        managed: [
          { base: "system", path: "/Library/Application Support/ClaudeCode", os: ["darwin"] },
          { base: "system", path: "/etc/claude-code" },
        ],
      },
      data: { user: [{ env: "OPENCODE_CONFIG_DIR" }, { base: "xdg-data", path: "opencode" }] },
    };
    entry(d, "settings.user").at = [
      { env: "CLINE_MCP_SETTINGS_PATH" },
      { env: "CLAUDE_CONFIG_DIR", path: ".claude.json" },
      { base: "root:config", path: "opencode.jsonc", when: "exists" },
      { base: "xdg-state", path: "x" },
      { base: "xdg-cache", path: "x" },
      { base: "xdg-config", path: "x/settings.json" },
    ];
    expect(errorsFor(d)).toEqual([]);
  });

  // Each case mutates a valid harness and names a fragment of the expected error.
  const invalid: [string, (d: Json) => void, RegExp][] = [
    [
      "unknown top-level property",
      (d) => {
        d.extra = 1;
      },
      /additionalProperties/,
    ],
    [
      "unknown entry property",
      (d) => {
        entry(d, "skills.user").glob = "*.md";
      },
      /\/paths\/0 additionalProperties/,
    ],
    [
      "the draft's root/write fields",
      (d) => {
        d.root = { env: "X", default: "~/.demo" };
      },
      /additionalProperties/,
    ],
    [
      "missing $schema",
      (d) => {
        delete d.$schema;
      },
      /required/,
    ],
    [
      "wrong $schema",
      (d) => {
        d.$schema = "https://example.com/x.json";
      },
      /\/\$schema const/,
    ],
    [
      "uppercase harness id",
      (d) => {
        d.id = "Demo";
      },
      /\/id pattern/,
    ],
    [
      "entry id without a scope suffix",
      (d) => {
        entry(d, "skills.user").id = "skills";
      },
      /\/paths\/0\/id pattern/,
    ],
    [
      "entry missing a required field",
      (d) => {
        delete entry(d, "skills.user").class;
      },
      /\/paths\/0 required/,
    ],
    [
      "kind outside the enum (the draft's `config`)",
      (d) => {
        entry(d, "settings.user").kind = "config";
      },
      /\/paths\/2\/kind enum/,
    ],
    [
      "scope outside the enum",
      (d) => {
        entry(d, "skills.user").scope = "global";
      },
      /\/scope enum/,
    ],
    [
      "class outside the enum",
      (d) => {
        entry(d, "skills.user").class = "public";
      },
      /\/class enum/,
    ],
    [
      "access outside the enum",
      (d) => {
        entry(d, "skills.user").access = "rw";
      },
      /\/access enum/,
    ],
    [
      "format outside the enum",
      (d) => {
        entry(d, "skills.user").format = "md";
      },
      /\/format enum/,
    ],
    [
      "confidence outside the enum",
      (d) => {
        entry(d, "skills.user").confidence = "guessed";
      },
      /\/confidence enum/,
    ],
    [
      "install outside the enum",
      (d) => {
        entry(d, "skills.user").install = true;
      },
      /\/install enum/,
    ],
    [
      "loc with both base and env",
      (d) => {
        entry(d, "skills.user").at = [{ base: "home", env: "X" }];
      },
      /\/at\/0 oneOf/,
    ],
    [
      "loc with neither base nor env",
      (d) => {
        entry(d, "skills.user").at = [{ path: "x" }];
      },
      /\/at\/0 oneOf/,
    ],
    [
      "unknown base",
      (d) => {
        entry(d, "skills.user").at = [{ base: "appdata", path: "x" }];
      },
      /\/base pattern/,
    ],
    [
      "system base without a path",
      (d) => {
        entry(d, "skills.user").at = [{ base: "system" }];
      },
      /\/at\/0 required/,
    ],
    [
      "system base with a relative path",
      (d) => {
        entry(d, "skills.user").at = [{ base: "system", path: "etc/x" }];
      },
      /\/path pattern/,
    ],
    [
      "absolute path on a non-system base",
      (d) => {
        entry(d, "skills.user").at = [{ base: "home", path: "/.demo" }];
      },
      /\/path pattern/,
    ],
    [
      "empty candidate chain",
      (d) => {
        entry(d, "skills.user").at = [];
      },
      /\/at minItems/,
    ],
    [
      "unknown os",
      (d) => {
        entry(d, "skills.user").at = [{ base: "home", os: ["macos"] }];
      },
      /\/os\/0 enum/,
    ],
    [
      "when other than exists",
      (d) => {
        entry(d, "skills.user").at = [{ base: "home", when: "missing" }, { base: "home" }];
      },
      /\/when const/,
    ],
    [
      "loc with an unknown property",
      (d) => {
        entry(d, "skills.user").at = [{ base: "home", glob: "*" }];
      },
      /\/at\/0 additionalProperties/,
    ],
    [
      "root scope outside the enum",
      (d) => {
        d.roots.config.global = [{ base: "home" }];
      },
      /\/roots\/config additionalProperties/,
    ],
    [
      "items without a layout",
      (d) => {
        delete entry(d, "skills.user").layout;
      },
      /\/paths\/0 required/,
    ],
    [
      "layout on a file",
      (d) => {
        entry(d, "settings.user").layout = "{name}.json";
      },
      /\/paths\/2\/layout false schema/,
    ],
    [
      "sections on a directory",
      (d) => {
        const e = entry(d, "settings.user");
        e.shape = "dir";
      },
      /\/paths\/2\/sections false schema/,
    ],
    [
      "dotted string keyPath",
      (d) => {
        entry(d, "settings.user").sections[0].keyPath = "mcp.servers";
      },
      /\/keyPath type/,
    ],
    [
      "section with the draft's write field",
      (d) => {
        entry(d, "settings.user").sections[0].write = true;
      },
      /\/sections\/0 additionalProperties/,
    ],
    [
      "ref entry that restates kind",
      (d) => {
        entry(d, "shared-skills.user").kind = "skill";
      },
      /\/paths\/1 additionalProperties/,
    ],
    [
      "malformed ref",
      (d) => {
        entry(d, "shared-skills.user").ref = "shared/skills.user";
      },
      /\/ref pattern/,
    ],
    [
      "keyedBy with an unknown identity",
      (d) => {
        entry(d, "transcripts.user").keyedBy[0].identity = "hostname";
      },
      /\/identity enum/,
    ],
    [
      "index on a file entry",
      (d) => {
        entry(d, "settings.user").index = "INDEX.md";
      },
      /\/index false schema/,
    ],
    [
      "frontmatter field with an unknown type",
      (d) => {
        entry(d, "skills.user").frontmatter = { fields: { name: { at: ["/name"], type: "list" } } };
      },
      /\/frontmatter\/fields\/name\/type enum/,
    ],
    [
      "frontmatter field located by a dotted path",
      (d) => {
        entry(d, "skills.user").frontmatter = { fields: { type: { at: ["metadata.type"], type: "string" } } };
      },
      /\/frontmatter\/fields\/type\/at\/0 pattern/,
    ],
    [
      "frontmatter with a load rule",
      (d) => {
        entry(d, "skills.user").frontmatter = {
          fields: { name: { at: ["/name"], type: "string" } },
          load: "x",
        };
      },
      /\/frontmatter additionalProperties/,
    ],
    [
      "database without a text column",
      (d) => {
        entry(d, "settings.user").database = { table: "t", columns: { id: "id" } };
      },
      /\/database\/columns required/,
    ],
    [
      "database with an unknown column role",
      (d) => {
        entry(d, "settings.user").database = {
          table: "t",
          columns: { id: "id", text: ["body"], scope: "s" },
        };
      },
      /\/database\/columns additionalProperties/,
    ],
    [
      "session field outside the fixed set",
      (d) => {
        entry(d, "transcripts.user").session.branch = [{ from: "path", segment: "session" }];
      },
      /\/session additionalProperties/,
    ],
    [
      "session locator with a regex",
      (d) => {
        entry(d, "transcripts.user").session.sessionId = [{ from: "path", segment: "session", regex: ".*" }];
      },
      /\/sessionId\/0 additionalProperties/,
    ],
    [
      "session locator from an unknown source",
      (d) => {
        entry(d, "transcripts.user").session.sessionId = [{ from: "filename" }];
      },
      /\/from enum/,
    ],
    [
      "record locator without a pointer",
      (d) => {
        entry(d, "transcripts.user").session.cwd = [{ from: "record", select: { line: 1 } }];
      },
      /\/cwd\/0 required/,
    ],
    [
      "record locator with a non-pointer",
      (d) => {
        entry(d, "transcripts.user").session.cwd = [{ from: "record", select: { line: 1 }, pointer: "cwd" }];
      },
      /\/pointer pattern/,
    ],
    [
      "select combining two forms",
      (d) => {
        entry(d, "transcripts.user").session.cwd = [
          { from: "record", select: { line: 1, firstLines: 5 }, pointer: "/cwd" },
        ];
      },
      /\/select maxProperties/,
    ],
    [
      "select line 0",
      (d) => {
        entry(d, "transcripts.user").session.cwd = [{ from: "record", select: { line: 0 }, pointer: "/cwd" }];
      },
      /\/line minimum/,
    ],
    [
      "source that is not a URL",
      (d) => {
        entry(d, "skills.user").sources = ["the docs"];
      },
      /\/sources\/0 pattern/,
    ],
    [
      "verified that is not a date",
      (d) => {
        entry(d, "skills.user").verified = "November 2026";
      },
      /\/verified pattern/,
    ],
    [
      "unsupported row without a reason",
      (d) => {
        delete d.unsupported[0].reason;
      },
      /\/unsupported\/0 required/,
    ],
    [
      "unsupported row with empty scopes",
      (d) => {
        d.unsupported[0].scopes = [];
      },
      /\/scopes minItems/,
    ],
    [
      "cli without names",
      (d) => {
        d.cli = { installPaths: [{ base: "home", path: ".local/bin/demo" }] };
      },
      /\/cli required/,
    ],
  ];

  it.each(invalid)("rejects: %s", (_name, mutate, expected) => {
    const d = demo();
    mutate(d);
    const errors = errorsFor(d);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(expected);
  });

  it("rejects a pseudo-harness with cli or roots.config", () => {
    const withCli = shared();
    withCli.cli = { names: ["x"] };
    expect(errorsFor(withCli).join("\n")).toMatch(/\/cli false schema/);

    const withConfig = shared();
    withConfig.roots = { config: { user: [{ base: "home", path: ".agents" }] } };
    expect(errorsFor(withConfig).join("\n")).toMatch(/\/roots\/config false schema/);

    const withOtherRoot = shared();
    withOtherRoot.roots = { agents: { user: [{ base: "home", path: ".agents" }] } };
    expect(errorsFor(withOtherRoot)).toEqual([]);
  });
});

describe("encodings.json", () => {
  const encodings = readJson("encodings.json");

  it("defines the encodings the core harnesses use", () => {
    expect(Object.keys(encodings).sort()).toEqual(["claude-path-v1", "identity"]);
    expect(encodings.identity.reversible).toBe(true);
    expect(encodings["claude-path-v1"].reversible).toBe(false);
  });

  it("does not claim claude-path-v1 is documented", () => {
    expect(encodings["claude-path-v1"].confidence).toBe("observed");
    expect(encodings["claude-path-v1"].evidence).toBeTruthy();
  });
});
