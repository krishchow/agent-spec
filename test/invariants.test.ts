import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  covers,
  dateProblems,
  formatViolation,
  lintSpec,
  loadSpecDir,
  RULES,
  resolveChain,
  validateSchema,
} from "../scripts/lint-invariants.mjs";
import { CORE_HARNESSES, entry, fixture, type Json, repoRoot, SCHEMA_ID, schemaPath } from "./helpers.js";

type Spec = ReturnType<typeof fixture>;
type RuleId = keyof typeof RULES;

const demoOf = (spec: Spec): Json => spec.files[1]?.data;
const sharedOf = (spec: Spec): Json => spec.files[0]?.data;

/** A plain entry at its own path, valid under every rule. */
function plain(id: string, overrides: Json = {}): Json {
  return {
    id,
    kind: "state",
    scope: id.split(".").pop(),
    class: "cache",
    access: "write",
    at: [{ base: "home", path: `.plain/${id}` }],
    shape: "dir",
    format: "mixed",
    confidence: "unverified",
    note: "NEEDS VERIFICATION.",
    ...overrides,
  };
}

interface Seed {
  rule: RuleId;
  name: string;
  mutate: (spec: Spec) => void;
  /** Must match the formatted violation: file, entry id, rule and message. */
  match: RegExp;
  /** Other rules the same edit unavoidably trips. */
  also?: RuleId[];
}

const seeds: Seed[] = [
  {
    rule: "harness-id-filename",
    name: "id differs from the filename",
    mutate: (s) => {
      (s.files[1] as Json).file = "harnesses/other.json";
    },
    match:
      /harnesses\/other\.json: \[harness-id-filename\] id "demo" does not equal the filename stem "other"/,
  },
  {
    rule: "harness-id-unique",
    name: "two files with one id",
    mutate: (s) => {
      s.files.push({ file: "harnesses/demo-copy.json", data: structuredClone(demoOf(s)) });
    },
    match:
      /demo-copy\.json: \[harness-id-unique\] harness id "demo" is already used by harnesses\/demo\.json/,
    also: ["harness-id-filename"],
  },
  {
    rule: "pseudo-only-shared",
    name: "a real harness marked pseudo",
    mutate: (s) => {
      demoOf(s).pseudo = true;
    },
    match: /demo\.json: \[pseudo-only-shared\] only "shared" may set pseudo: true, but "demo" does/,
  },
  {
    rule: "pseudo-only-shared",
    name: "shared not marked pseudo",
    mutate: (s) => {
      delete sharedOf(s).pseudo;
      sharedOf(s).roots = { config: { user: [{ base: "home", path: ".agents" }] } };
    },
    match: /shared\.json: \[pseudo-only-shared\] "shared" must set pseudo: true/,
  },
  {
    rule: "pseudo-only-shared",
    name: "pseudo-harness with a cli block",
    mutate: (s) => {
      sharedOf(s).cli = { names: ["x"] };
    },
    match: /shared\.json: \[pseudo-only-shared\] a pseudo-harness must not define cli/,
  },
  {
    rule: "config-root-required",
    name: "no roots.config.user",
    mutate: (s) => {
      const d = demoOf(s);
      for (const e of d.paths) if (e.at) e.at = [{ base: "home", path: `.demo/${e.id}` }];
      delete d.roots.config.user;
    },
    match: /demo\.json: \[config-root-required\] a non-pseudo harness must define roots\.config\.user/,
    also: ["ref-equals-target"],
  },
  {
    rule: "entry-id-unique",
    name: "duplicate entry id",
    mutate: (s) => {
      demoOf(s).paths.push(plain("skills.user"));
    },
    match: /demo\.json: skills\.user: \[entry-id-unique\] entry id "skills\.user" appears more than once/,
  },
  {
    rule: "id-scope-suffix",
    name: "id suffix differs from scope",
    mutate: (s) => {
      demoOf(s).paths.push(plain("extra.project", { scope: "user" }));
    },
    match: /extra\.project: \[id-scope-suffix\] id ends in "\.project" but its scope is "user"/,
  },
  {
    rule: "id-scope-suffix",
    name: "ref id suffix differs from the target's scope",
    mutate: (s) => {
      const ref = entry(demoOf(s), "shared-skills.user");
      ref.id = "shared-skills.project";
    },
    match: /shared-skills\.project: \[id-scope-suffix\] .*its target shared#skills\.user has scope "user"/,
  },
  {
    rule: "no-project-local",
    name: "entry in the reserved scope",
    mutate: (s) => {
      demoOf(s).paths.push(plain("extra.project", { scope: "project-local" }));
    },
    match: /extra\.project: \[no-project-local\] scope "project-local" is reserved/,
    also: ["id-scope-suffix"],
  },
  {
    rule: "no-project-local",
    name: "root defined for the reserved scope",
    mutate: (s) => {
      demoOf(s).roots.config["project-local"] = [{ base: "project", path: ".demo.local" }];
    },
    match: /\[no-project-local\] roots\.config defines the reserved scope "project-local"/,
  },
  {
    rule: "root-exists",
    name: "undefined root",
    mutate: (s) => {
      entry(demoOf(s), "skills.user").at = [{ base: "root:nope", path: "skills" }];
    },
    match: /skills\.user: \[root-exists\] at: root "nope" is not defined in roots/,
  },
  {
    rule: "root-exists",
    name: "root not defined for the entry's scope",
    mutate: (s) => {
      demoOf(s).paths.push(plain("policy.managed", { at: [{ base: "root:config", path: "policy.json" }] }));
    },
    match: /policy\.managed: \[root-exists\] at: root "config" is not defined for scope "managed"/,
  },
  {
    rule: "root-exists",
    name: "root referencing an undefined root",
    mutate: (s) => {
      demoOf(s).roots.config.user = [{ base: "root:home", path: ".demo" }];
    },
    match: /\[root-exists\] roots\.config\.user: root "home" is not defined in roots/,
  },
  {
    rule: "roots-acyclic",
    name: "two roots referencing each other",
    mutate: (s) => {
      demoOf(s).roots.a = { user: [{ base: "root:b", path: "a" }] };
      demoOf(s).roots.b = { user: [{ base: "root:a", path: "b" }] };
    },
    match: /\[roots-acyclic\] roots form a cycle at scope "user": a -> b -> a/,
  },
  {
    rule: "roots-acyclic",
    name: "a root referencing itself",
    mutate: (s) => {
      demoOf(s).roots.loop = { project: [{ base: "root:loop", path: "x" }] };
    },
    match: /\[roots-acyclic\] roots form a cycle at scope "project": loop -> loop/,
  },
  {
    rule: "chain-last-unconditional",
    name: "chain ending in an env candidate",
    mutate: (s) => {
      entry(demoOf(s), "skills.user").at = [{ base: "root:config", path: "skills" }, { env: "DEMO_SKILLS" }];
    },
    match:
      /skills\.user: \[chain-last-unconditional\] at: the last candidate is an env candidate \(DEMO_SKILLS\)/,
  },
  {
    rule: "chain-last-unconditional",
    name: "chain ending in when: exists",
    mutate: (s) => {
      entry(demoOf(s), "settings.user").at.pop();
    },
    match: /settings\.user: \[chain-last-unconditional\] at: the last candidate is when: "exists"/,
  },
  {
    rule: "chain-last-unconditional",
    name: "root chain ending in an env candidate",
    mutate: (s) => {
      demoOf(s).roots.config.user = [{ env: "DEMO_HOME" }];
    },
    match: /\[chain-last-unconditional\] roots\.config\.user: the last candidate is an env candidate/,
  },
  {
    rule: "path-no-dotdot",
    name: "path escaping its base",
    mutate: (s) => {
      entry(demoOf(s), "skills.user").at = [{ base: "root:config", path: "../other/skills" }];
    },
    match: /skills\.user: \[path-no-dotdot\] at: path "\.\.\/other\/skills" contains a "\.\." segment/,
  },
  {
    rule: "ref-resolves",
    name: "ref to an unknown harness",
    mutate: (s) => {
      entry(demoOf(s), "shared-skills.user").ref = "nope#skills.user";
    },
    match: /shared-skills\.user: \[ref-resolves\] ref "nope#skills\.user": no harness "nope"/,
  },
  {
    rule: "ref-resolves",
    name: "ref to an unknown entry",
    mutate: (s) => {
      entry(demoOf(s), "shared-skills.user").ref = "shared#agents.user";
    },
    match: /\[ref-resolves\] ref "shared#agents\.user": harness "shared" has no entry "agents\.user"/,
  },
  {
    rule: "ref-one-hop",
    name: "ref to a ref",
    mutate: (s) => {
      s.files.push({
        file: "harnesses/other.json",
        data: {
          $schema: SCHEMA_ID,
          id: "other",
          label: "Other",
          roots: { config: { user: [{ base: "home", path: ".other" }] } },
          paths: [
            {
              id: "demo-skills.user",
              ref: "demo#shared-skills.user",
              access: "read",
              confidence: "unverified",
              note: "NEEDS VERIFICATION.",
            },
          ],
        },
      });
    },
    match:
      /other\.json: demo-skills\.user: \[ref-one-hop\] ref "demo#shared-skills\.user" points at another ref/,
  },
  {
    rule: "ref-equals-target",
    name: "ref whose own chain lands somewhere else",
    mutate: (s) => {
      entry(demoOf(s), "shared-skills.user").at = [{ base: "home", path: ".agent/skills" }];
    },
    match:
      /shared-skills\.user: \[ref-equals-target\] on darwin with an empty environment, at resolves to \/home\/u\/\.agent\/skills but shared#skills\.user resolves to \/home\/u\/\.agents\/skills/,
  },
  {
    rule: "confidence-sourcing",
    name: "documented without sources",
    mutate: (s) => {
      entry(demoOf(s), "skills.user").sources = [];
    },
    match: /skills\.user: \[confidence-sourcing\] `documented` requires a non-empty `sources` list/,
  },
  {
    rule: "confidence-sourcing",
    name: "documented without a verified date",
    mutate: (s) => {
      delete entry(demoOf(s), "skills.user").verified;
    },
    match: /skills\.user: \[confidence-sourcing\] `documented` requires a `verified` date/,
  },
  {
    rule: "confidence-sourcing",
    name: "documented ref without sources",
    mutate: (s) => {
      delete entry(demoOf(s), "shared-skills.user").sources;
    },
    match: /shared-skills\.user: \[confidence-sourcing\] `documented` requires a non-empty `sources` list/,
  },
  {
    rule: "confidence-sourcing",
    name: "observed without evidence",
    mutate: (s) => {
      delete entry(demoOf(s), "settings.user").evidence;
    },
    match: /settings\.user: \[confidence-sourcing\] `observed` requires `evidence`/,
  },
  {
    rule: "confidence-sourcing",
    name: "observed without a verified date",
    mutate: (s) => {
      delete entry(demoOf(s), "settings.user").verified;
    },
    match: /settings\.user: \[confidence-sourcing\] `observed` requires a `verified` date/,
  },
  {
    rule: "confidence-sourcing",
    name: "unverified with a verified date",
    mutate: (s) => {
      entry(demoOf(s), "transcripts.user").verified = "2026-01-01";
    },
    match: /transcripts\.user: \[confidence-sourcing\] `unverified` must not carry a `verified` date/,
  },
  {
    rule: "secret-not-installable",
    name: "secret file with sections",
    mutate: (s) => {
      entry(demoOf(s), "credentials.user").sections = [{ kind: "settings", keyPath: ["tokens"] }];
    },
    match: /credentials\.user: \[secret-not-installable\] a secret entry must not declare sections/,
  },
  {
    rule: "secret-not-installable",
    name: "secret items marked installable",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("keys.user", { class: "secret", shape: "items", layout: "{name}.pem", install: "supported" }),
      );
    },
    match: /keys\.user: \[secret-not-installable\] a secret entry must not be an install target/,
  },
  {
    rule: "verified-date",
    name: "a date that does not exist",
    mutate: (s) => {
      entry(demoOf(s), "skills.user").verified = "2026-02-31";
    },
    match: /skills\.user: \[verified-date\] verified "2026-02-31" is not a real calendar date/,
  },
  {
    rule: "verified-date",
    name: "a date in the future",
    mutate: (s) => {
      entry(demoOf(s), "settings.user").verified = "2099-01-01";
    },
    match: /settings\.user: \[verified-date\] verified "2099-01-01" is in the future/,
  },
  {
    rule: "verified-date",
    name: "an encoding verified on an impossible date",
    mutate: (s) => {
      s.encodings["claude-path-v1"].verified = "2026-13-01";
    },
    match:
      /encodings\.json: claude-path-v1: \[verified-date\] verified "2026-13-01" is not a real calendar date/,
  },
  {
    rule: "unverified-needs-note",
    name: "an unverified entry without a note",
    mutate: (s) => {
      delete entry(demoOf(s), "transcripts.user").note;
    },
    match: /transcripts\.user: \[unverified-needs-note\] an unverified entry needs a note/,
  },
  {
    rule: "unverified-needs-note",
    name: "an unverified ref without a note",
    mutate: (s) => {
      const ref = entry(demoOf(s), "shared-skills.user");
      ref.confidence = "unverified";
      delete ref.verified;
    },
    match: /shared-skills\.user: \[unverified-needs-note\] an unverified entry needs a note/,
  },
  {
    rule: "secret-containment",
    name: "an opaque directory that holds the credentials file",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("data.user", { class: "accumulated", at: [{ base: "root:config" }], shape: "dir" }),
      );
    },
    match:
      /data\.user: \[secret-containment\] \/home\/u\/\.demo \(class "accumulated", shape "dir"\) covers the secret entry "credentials\.user" at \/home\/u\/\.demo\/auth\.json/,
  },
  {
    rule: "secret-containment",
    name: "items whose layout matches the credentials file",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("json.user", { at: [{ base: "root:config" }], shape: "items", layout: "{name}.json" }),
      );
    },
    match: /json\.user: \[secret-containment\] .* covers the secret entry "credentials\.user"/,
  },
  {
    rule: "may-contain-secrets",
    name: "an MCP file without the flag",
    mutate: (s) => {
      delete entry(demoOf(s), "settings.user").mayContainSecrets;
    },
    match: /settings\.user: \[may-contain-secrets\] an MCP or settings file routinely carries tokens/,
  },
  {
    rule: "may-contain-secrets",
    name: "a secret entry carrying the flag",
    mutate: (s) => {
      entry(demoOf(s), "credentials.user").mayContainSecrets = true;
    },
    match: /credentials\.user: \[may-contain-secrets\] a secret entry is secret outright/,
  },
  {
    rule: "credentials-secret",
    name: "credentials classed as config",
    mutate: (s) => {
      entry(demoOf(s), "credentials.user").class = "config";
    },
    match:
      /credentials\.user: \[credentials-secret\] kind "credentials" requires class "secret", not "config"/,
  },
  {
    rule: "install-shape",
    name: "install on a file entry",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("hooks.user", {
          kind: "hook",
          class: "config",
          shape: "file",
          format: "json",
          install: "preferred",
        }),
      );
    },
    match:
      /hooks\.user: \[install-shape\] install requires shape "items" with a \{name\} placeholder .*shape is "file"/,
  },
  {
    rule: "install-shape",
    name: "install on items without {name}",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("agents.user", {
          kind: "agent",
          class: "authored",
          shape: "items",
          layout: "*.md",
          format: "markdown",
          install: "preferred",
        }),
      );
    },
    match: /agents\.user: \[install-shape\] .*layout "\*\.md"/,
  },
  {
    rule: "one-preferred",
    name: "entry and ref both preferred",
    mutate: (s) => {
      entry(demoOf(s), "shared-skills.user").install = "preferred";
    },
    match:
      /\[one-preferred\] 2 install: "preferred" targets for kind "skill" at scope "user": skills\.user, shared-skills\.user/,
  },
  {
    rule: "one-preferred",
    name: "two sections both preferred",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("mcp.user", {
          kind: "mcp",
          class: "config",
          shape: "file",
          format: "json",
          sections: [{ kind: "mcp", keyPath: ["servers"], install: "preferred" }],
          mayContainSecrets: true,
        }),
      );
    },
    match:
      /mcp\.user: \[one-preferred\] 2 install: "preferred" targets for kind "mcp" at scope "user": settings\.user sections\[0\], mcp\.user sections\[0\]/,
  },
  {
    rule: "duplicate-path",
    name: "two entries at one location",
    mutate: (s) => {
      demoOf(s).paths.push(plain("auth.user", { at: [{ base: "home", path: ".demo/auth.json" }] }));
    },
    match:
      /auth\.user: \[duplicate-path\] resolves to \/home\/u\/\.demo\/auth\.json on darwin, the same location as "credentials\.user"/,
  },
  {
    rule: "duplicate-path",
    name: "two entries that only collide on one OS",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("auth.user", {
          at: [
            { base: "home", path: ".demo/auth.json", os: ["linux"] },
            { base: "home", path: ".demo/keychain" },
          ],
        }),
      );
    },
    match: /auth\.user: \[duplicate-path\] resolves to \/home\/u\/\.demo\/auth\.json on linux/,
  },
  {
    rule: "session-transcript-only",
    name: "session block on a settings file",
    mutate: (s) => {
      entry(demoOf(s), "settings.user").session = {
        cwd: [{ from: "record", select: { line: 1 }, pointer: "/cwd" }],
      };
    },
    match:
      /settings\.user: \[session-transcript-only\] session is only allowed on kind "transcript", not "settings"/,
  },
  {
    rule: "layout-placeholders",
    name: "undeclared layout placeholder",
    mutate: (s) => {
      entry(demoOf(s), "transcripts.user").keyedBy.shift();
    },
    match:
      /transcripts\.user: \[layout-placeholders\] layout placeholder \{project\} is not declared in keyedBy/,
  },
  {
    rule: "layout-placeholders",
    name: "keyedBy segment missing from the layout",
    mutate: (s) => {
      entry(demoOf(s), "transcripts.user").keyedBy.push({
        segment: "branch",
        identity: "name",
        encoding: "identity",
      });
    },
    match:
      /transcripts\.user: \[layout-placeholders\] keyedBy segment "branch" is not a placeholder of layout/,
  },
  {
    rule: "layout-placeholders",
    name: "session path locator naming an unknown segment",
    mutate: (s) => {
      entry(demoOf(s), "transcripts.user").session.sessionId = [{ from: "path", segment: "stem" }];
    },
    match: /transcripts\.user: \[layout-placeholders\] session\.sessionId reads path segment "stem"/,
  },
  {
    rule: "layout-grammar",
    name: "layout with an empty segment",
    mutate: (s) => {
      entry(demoOf(s), "skills.user").layout = "{name}//SKILL.md";
    },
    match: /skills\.user: \[layout-grammar\] layout "\{name\}\/\/SKILL\.md" is not a relative template/,
  },
  {
    rule: "layout-grammar",
    name: "layout with an unclosed placeholder",
    mutate: (s) => {
      demoOf(s).paths.push(plain("notes.user", { shape: "items", layout: "{name.md" }));
    },
    match: /notes\.user: \[layout-grammar\] layout "\{name\.md"/,
  },
  {
    rule: "layout-grammar",
    name: "layout climbing out of its directory",
    mutate: (s) => {
      demoOf(s).paths.push(plain("notes.user", { shape: "items", layout: "../{name}.md" }));
    },
    match: /notes\.user: \[layout-grammar\] layout "\.\.\/\{name\}\.md"/,
  },
  {
    rule: "encoding-exists",
    name: "unknown encoding",
    mutate: (s) => {
      entry(demoOf(s), "transcripts.user").keyedBy[0].encoding = "claude-path-v9";
    },
    match:
      /transcripts\.user: \[encoding-exists\] keyedBy encoding "claude-path-v9" is not defined in encodings\.json/,
  },
  {
    rule: "encoding-shape",
    name: "encoding without a reversible flag",
    mutate: (s) => {
      s.encodings["new-enc"] = { rule: "Something.", confidence: "unverified" };
    },
    match: /encodings\.json: new-enc: \[encoding-shape\] `reversible` must be a boolean/,
  },
  {
    rule: "encoding-shape",
    name: "observed encoding without evidence",
    mutate: (s) => {
      delete s.encodings["claude-path-v1"].evidence;
    },
    match: /encodings\.json: claude-path-v1: \[encoding-shape\] `observed` requires `evidence`/,
  },
  {
    rule: "encoding-shape",
    name: "identity encoding removed",
    mutate: (s) => {
      delete s.encodings.identity;
    },
    match: /encodings\.json: identity: \[encoding-shape\] the built-in "identity" encoding is missing/,
    also: ["encoding-exists"],
  },
  {
    rule: "unsupported-conflict",
    name: "installable entry of an unsupported kind",
    mutate: (s) => {
      demoOf(s).unsupported.push({ kind: "skill", scopes: ["user"], reason: "No skills." });
    },
    match:
      /skills\.user: \[unsupported-conflict\] skills\.user is an install target for kind "skill" at scope "user"/,
  },
  {
    rule: "index-layout",
    name: "index on a dir entry",
    mutate: (s) => {
      demoOf(s).paths.push(plain("notes.user", { index: "MEMORY.md" }));
    },
    match: /notes\.user: \[index-layout\] index is only allowed on shape "items", not "dir"/,
  },
  {
    rule: "index-layout",
    name: "index with a wildcard",
    mutate: (s) => {
      demoOf(s).paths.push(plain("notes.user", { shape: "items", layout: "{name}.md", index: "*.idx" }));
    },
    match: /notes\.user: \[index-layout\] index "\*\.idx" is not a relative template/,
  },
  {
    rule: "index-layout",
    name: "index that is one file per item",
    mutate: (s) => {
      demoOf(s).paths.push(plain("notes.user", { shape: "items", layout: "{name}.md", index: "{name}.idx" }));
    },
    match: /notes\.user: \[index-layout\] index "\{name\}\.idx" uses \{name\}/,
  },
  {
    rule: "index-layout",
    name: "index with a placeholder the layout lacks",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("notes.user", { shape: "items", layout: "{name}.md", index: "{project}/MEMORY.md" }),
      );
    },
    match: /notes\.user: \[index-layout\] index placeholder \{project\} is not a placeholder of layout/,
  },
  {
    rule: "frontmatter-markdown",
    name: "frontmatter on a JSON file",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("notes.user", {
          shape: "file",
          format: "json",
          frontmatter: { fields: { type: { at: ["/type"], type: "string" } } },
        }),
      );
    },
    match: /notes\.user: \[frontmatter-markdown\] frontmatter requires format "markdown", not "json"/,
  },
  {
    rule: "frontmatter-markdown",
    name: "allowed values on a timestamp field",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("notes.user", {
          shape: "file",
          format: "markdown",
          frontmatter: { fields: { modified: { at: ["/modified"], type: "timestamp", values: ["now"] } } },
        }),
      );
    },
    match:
      /notes\.user: \[frontmatter-markdown\] frontmatter field "modified" lists values but its type is "timestamp"/,
  },
  {
    rule: "database-mapping",
    name: "missing SQLite join target",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("notes.user", {
          shape: "file",
          format: "sqlite",
          database: {
            table: "notes",
            columns: { id: "id", text: ["body"] },
            projectJoin: { entry: "missing.user", localColumn: "id", targetColumn: "id", cwd: "cwd" },
          },
        }),
      );
    },
    match: /invalid project join target "missing.user"/,
  },
  {
    rule: "database-sqlite",
    name: "database on a markdown file",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("notes.user", {
          shape: "file",
          format: "markdown",
          database: { table: "notes", columns: { id: "id", text: ["body"] } },
        }),
      );
    },
    match: /notes\.user: \[database-sqlite\] database requires format "sqlite", not "markdown"/,
  },
  {
    rule: "memory-not-installable",
    name: "memory store marked as an install target",
    mutate: (s) => {
      demoOf(s).paths.push(
        plain("memory.user", {
          kind: "memory",
          class: "accumulated",
          shape: "items",
          layout: "{name}.md",
          install: "supported",
        }),
      );
    },
    match: /memory\.user: \[memory-not-installable\] a memory entry is read out, never installed into/,
  },
  {
    rule: "memory-not-installable",
    name: "memory section marked as an install target",
    mutate: (s) => {
      entry(demoOf(s), "settings.user").sections.push({
        kind: "memory",
        keyPath: ["memories"],
        install: "supported",
      });
    },
    match: /settings\.user: \[memory-not-installable\] settings\.user sections\[1\] is a memory surface/,
  },
  {
    rule: "unsupported-conflict",
    name: "installable section of an unsupported kind",
    mutate: (s) => {
      demoOf(s).unsupported.push({ kind: "mcp", scopes: ["user"], reason: "No MCP." });
    },
    match:
      /settings\.user: \[unsupported-conflict\] settings\.user sections\[0\] is an install target for kind "mcp"/,
  },
];

describe("lint-invariants: clean inputs", () => {
  it("passes the fixture, which is also schema-valid", async () => {
    const spec = fixture();
    expect(await validateSchema(spec.files, schemaPath)).toEqual([]);
    expect(lintSpec(spec).map(formatViolation)).toEqual([]);
  });

  it("passes the five core harness files", async () => {
    const spec = loadSpecDir(repoRoot);
    const ids = spec.files.map((f) => f.data.id);
    for (const id of CORE_HARNESSES) expect(ids).toContain(id);
    expect((await validateSchema(spec.files, schemaPath)).map(formatViolation)).toEqual([]);
    expect(lintSpec(spec).map(formatViolation)).toEqual([]);
  });

  it("allows an unsupported kind to coexist with a non-installable entry of that kind", () => {
    const spec = fixture();
    demoOf(spec).paths.push(
      plain("prompts.user", { kind: "command", class: "authored", shape: "items", layout: "{name}.md" }),
    );
    expect(lintSpec(spec).map(formatViolation)).toEqual([]);
  });

  it("allows entries that share a directory but differ in layout", () => {
    const spec = fixture();
    demoOf(spec).paths.push(
      plain("memory.user", {
        kind: "memory",
        class: "accumulated",
        at: [{ base: "root:config", path: "projects" }],
        shape: "items",
        layout: "{project}/memory/{name}.md",
        keyedBy: [{ segment: "project", identity: "git-root", encoding: "claude-path-v1" }],
      }),
    );
    expect(lintSpec(spec).map(formatViolation)).toEqual([]);
  });

  it("allows a described memory store: an index, frontmatter fields and a database table", async () => {
    const spec = fixture();
    demoOf(spec).paths.push(
      plain("memory.user", {
        kind: "memory",
        class: "accumulated",
        at: [{ base: "root:config", path: "projects" }],
        shape: "items",
        layout: "{project}/memory/{name}.md",
        format: "markdown",
        keyedBy: [{ segment: "project", identity: "git-root", encoding: "claude-path-v1" }],
        index: "{project}/memory/MEMORY.md",
        frontmatter: {
          fields: {
            type: { at: ["/metadata/type", "/type"], type: "string", values: ["user", "project"] },
            modified: { at: ["/modified"], type: "timestamp" },
          },
        },
      }),
      plain("memory-db.user", {
        kind: "memory",
        class: "accumulated",
        at: [{ base: "root:config", path: "memory.sqlite" }],
        shape: "file",
        format: "sqlite",
        database: { table: "notes", columns: { id: "id", text: ["body"], project: "cwd", written: "at" } },
      }),
    );
    expect((await validateSchema(spec.files, schemaPath)).map(formatViolation)).toEqual([]);
    expect(lintSpec(spec).map(formatViolation)).toEqual([]);
  });

  it("allows a secret directory around a secret file, and items that do not match it", () => {
    const spec = fixture();
    demoOf(spec).paths.push(
      plain("vault.user", { class: "secret", at: [{ base: "root:config" }], shape: "dir" }),
      plain("db.user", { at: [{ base: "root:config" }], shape: "items", layout: "logs_*.sqlite" }),
      plain("sibling.user", { class: "accumulated", at: [{ base: "root:config", path: "auth.json.d" }] }),
    );
    expect(lintSpec(spec).map(formatViolation)).toEqual([]);
  });

  it("covers(): dir, items, nested and bundle", () => {
    const dir = { shape: "dir" };
    expect(covers(dir, "/a", "/a/b/c")).toBe(true);
    expect(covers(dir, "/a", "/ab")).toBe(false);
    const items = { shape: "items", layout: "{name}.md" };
    expect(covers(items, "/a", "/a/x.md")).toBe(true);
    expect(covers(items, "/a", "/a/sub/x.md")).toBe(false);
    expect(covers({ ...items, nested: true }, "/a", "/a/sub/x.md")).toBe(true);
    const bundle = { shape: "items", layout: "{name}/SKILL.md", bundle: true };
    expect(covers(bundle, "/a", "/a/tool/keys/token.json")).toBe(true);
    expect(covers(bundle, "/a", "/a/token.json")).toBe(false);
    expect(covers({ shape: "items", layout: "logs_*.sqlite*" }, "/a", "/a/logs_2.sqlite-wal")).toBe(true);
  });

  it("dateProblems(): calendar dates up to tomorrow (UTC)", () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    expect(dateProblems(undefined, now)).toEqual([]);
    expect(dateProblems("2026-11-29", now)).toEqual([]);
    expect(dateProblems("2026-11-30", now)).toEqual([]);
    expect(dateProblems("2026-12-01", now)).toHaveLength(1);
    expect(dateProblems("2024-02-29", now)).toEqual([]);
    expect(dateProblems("2026-02-29", now)).toHaveLength(1);
    expect(dateProblems("2026-2-9", now)).toHaveLength(1);
  });

  it("allows a ref with its own chain when it equals the target under an empty environment", () => {
    // The reconciliation: OpenCode reads the literal ~/.claude/skills, not CLAUDE_CONFIG_DIR.
    const opencode = loadSpecDir(repoRoot).files.find((f) => f.data.id === "opencode")?.data;
    expect(entry(opencode, "claude-skills.user").at).toEqual([{ base: "home", path: ".claude/skills" }]);
    expect(entry(opencode, "claude-skills.project").at).toEqual([
      { base: "project", path: ".claude/skills" },
    ]);
  });
});

describe("lint-invariants: seeded violations", () => {
  it("has a seeded violation for every rule", () => {
    const covered = new Set(seeds.map((s) => s.rule));
    expect(Object.keys(RULES).filter((rule) => !covered.has(rule as RuleId))).toEqual([]);
  });

  it.each(seeds.map((s) => [s.rule, s.name, s] as const))("%s: %s", (_rule, _name, seed) => {
    const spec = fixture();
    seed.mutate(spec);
    const violations = lintSpec(spec);
    const formatted = violations.map(formatViolation);
    const hits = violations.filter((v) => v.rule === seed.rule);

    expect(hits.length, `expected a ${seed.rule} violation, got:\n${formatted.join("\n")}`).toBeGreaterThan(
      0,
    );
    expect(hits.map(formatViolation).join("\n")).toMatch(seed.match);
    // The seed must not trip unrelated rules, or the test would not prove which rule caught it.
    const allowed = new Set<string>([seed.rule, ...(seed.also ?? [])]);
    expect(violations.filter((v) => !allowed.has(v.rule)).map(formatViolation)).toEqual([]);
  });
});

describe("lint-invariants: resolveChain", () => {
  const harness = {
    roots: {
      home: { user: [{ env: "DEMO_HOME" }, { base: "home" }] },
      config: {
        user: [{ base: "root:home", path: ".demo" }],
        managed: [
          { base: "system", path: "/Library/Application Support/Demo", os: ["darwin"] },
          { base: "system", path: "/etc/demo" },
        ],
      },
    },
  };
  const env = (vars: Record<string, string> = {}, platform = "linux") => ({
    home: "/home/u",
    projectRoot: "/project",
    vars,
    platform,
  });

  it("follows roots through other roots and honours an absolute env value", () => {
    const chain = [{ base: "root:config", path: "skills" }];
    expect(resolveChain(harness, chain, "user", env()).path).toBe("/home/u/.demo/skills");
    expect(resolveChain(harness, chain, "user", env({ DEMO_HOME: "/alt" })).path).toBe("/alt/.demo/skills");
  });

  it("ignores env values that are empty or relative", () => {
    const chain = [
      { env: "X", path: "f" },
      { base: "home", path: "f" },
    ];
    expect(resolveChain(harness, chain, "user", env({ X: "" })).path).toBe("/home/u/f");
    expect(resolveChain(harness, chain, "user", env({ X: "rel/dir" })).path).toBe("/home/u/f");
    expect(resolveChain(harness, chain, "user", env({ X: "/abs" })).path).toBe("/abs/f");
  });

  it("filters candidates by os", () => {
    const chain = [{ base: "root:config", path: "managed.json" }];
    expect(resolveChain(harness, chain, "managed", env({}, "darwin")).path).toBe(
      "/Library/Application Support/Demo/managed.json",
    );
    expect(resolveChain(harness, chain, "managed", env({}, "linux")).path).toBe("/etc/demo/managed.json");
  });

  it("skips when: exists candidates without an exists callback but still lists them", () => {
    const chain = [
      { base: "xdg-config", path: "demo/c.jsonc", when: "exists" },
      { base: "xdg-config", path: "demo/c.json" },
    ];
    const without = resolveChain(harness, chain, "user", env());
    expect(without.path).toBe("/home/u/.config/demo/c.json");
    expect(without.candidates).toEqual(["/home/u/.config/demo/c.jsonc", "/home/u/.config/demo/c.json"]);
    const withExists = resolveChain(harness, chain, "user", { ...env(), exists: () => true });
    expect(withExists.path).toBe("/home/u/.config/demo/c.jsonc");
    expect(resolveChain(harness, chain, "user", env({ XDG_CONFIG_HOME: "/xdg" })).path).toBe(
      "/xdg/demo/c.json",
    );
  });

  it("never chooses a candidate with a condition it does not know", () => {
    const chain = [
      { base: "home", path: "a", when: "missing" },
      { base: "home", path: "b" },
    ];
    const result = resolveChain(harness, chain, "user", { ...env(), exists: () => true });
    expect(result.path).toBe("/home/u/b");
    expect(result.candidates).toEqual(["/home/u/a", "/home/u/b"]);
  });
});

describe("lint-invariants: command line", () => {
  const script = join(repoRoot, "scripts", "lint-invariants.mjs");
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function checkout(mutate: (spec: Spec) => void): string {
    const spec = fixture();
    mutate(spec);
    const dir = mkdtempSync(join(tmpdir(), "agent-spec-lint-"));
    dirs.push(dir);
    mkdirSync(join(dir, "harnesses"));
    for (const f of spec.files) writeFileSync(join(dir, f.file), JSON.stringify(f.data, null, 2));
    writeFileSync(join(dir, "encodings.json"), JSON.stringify(spec.encodings, null, 2));
    return dir;
  }
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

  it("exits 0 on this repository", () => {
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/ok: \d+ harness file\(s\) validate and pass every invariant/);
  });

  it("exits 0 on a clean fixture checkout", () => {
    const result = run(
      "--root",
      checkout(() => {}),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("exits 1 and names file, entry and rule on an invariant violation", () => {
    const dir = checkout((s) => {
      entry(demoOf(s), "credentials.user").class = "config";
    });
    const result = run("--root", dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'harnesses/demo.json: credentials.user: [credentials-secret] kind "credentials" requires class "secret", not "config"',
    );
    expect(result.stderr).toContain("1 violation(s)");
  });

  it("exits 1 with a [schema] violation on a schema-invalid file", () => {
    const dir = checkout((s) => {
      entry(demoOf(s), "skills.user").glob = "**/SKILL.md";
    });
    const result = run("--root", dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /harnesses\/demo\.json: skills\.user: \[schema\] \/paths\/0 must NOT have additional properties \("glob"\)/,
    );
  });

  it("exits 1 when there are no harness files", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-spec-lint-"));
    dirs.push(dir);
    mkdirSync(join(dir, "harnesses"));
    expect(run("--root", dir).status).toBe(1);
  });
});
