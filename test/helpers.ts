import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SCHEMA_ID = "https://krishchow.github.io/agent-spec/schema/v1/harness.schema.json";
export const schemaPath = join(repoRoot, "schema", "v1", "harness.schema.json");

export const CORE_HARNESSES = ["shared", "claude", "codex", "factory", "opencode"];
/** The id of every harness file in the repository. */
export const ALL_HARNESSES = readdirSync(join(repoRoot, "harnesses"))
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.slice(0, -".json".length))
  .sort();

// biome-ignore lint/suspicious/noExplicitAny: harness documents are deliberately untyped test data.
export type Json = any;

export function readJson(...segments: string[]): Json {
  return JSON.parse(readFileSync(join(repoRoot, ...segments), "utf8"));
}

/** A small, valid two-file spec that every seeded-violation test mutates. */
export function fixture(): { files: { file: string; data: Json }[]; encodings: Json } {
  const shared = {
    $schema: SCHEMA_ID,
    id: "shared",
    label: "Shared",
    pseudo: true,
    paths: [
      {
        id: "skills.user",
        kind: "skill",
        scope: "user",
        class: "authored",
        access: "read",
        at: [{ base: "home", path: ".agents/skills" }],
        shape: "items",
        layout: "{name}/SKILL.md",
        bundle: true,
        format: "markdown",
        confidence: "documented",
        sources: ["https://example.com/skills"],
        verified: "2026-01-01",
      },
    ],
  };
  const demo = {
    $schema: SCHEMA_ID,
    id: "demo",
    label: "Demo",
    roots: {
      config: {
        user: [{ env: "DEMO_HOME" }, { base: "home", path: ".demo" }],
        project: [{ base: "project", path: ".demo" }],
      },
    },
    paths: [
      {
        id: "skills.user",
        kind: "skill",
        scope: "user",
        class: "authored",
        access: "read",
        install: "preferred",
        at: [{ base: "root:config", path: "skills" }],
        shape: "items",
        layout: "{name}/SKILL.md",
        bundle: true,
        format: "markdown",
        confidence: "documented",
        sources: ["https://example.com/skills"],
        verified: "2026-01-01",
      },
      {
        id: "shared-skills.user",
        ref: "shared#skills.user",
        access: "read",
        install: "supported",
        at: [{ base: "home", path: ".agents/skills" }],
        confidence: "documented",
        sources: ["https://example.com/skills"],
        verified: "2026-01-01",
      },
      {
        id: "settings.user",
        kind: "settings",
        scope: "user",
        class: "config",
        access: "read-write",
        at: [
          { base: "root:config", path: "settings.jsonc", when: "exists" },
          { base: "root:config", path: "settings.json" },
        ],
        shape: "file",
        format: "jsonc",
        sections: [{ kind: "mcp", keyPath: ["mcpServers"], install: "preferred" }],
        mayContainSecrets: true,
        confidence: "observed",
        verified: "2026-01-01",
        evidence: "Seen on demo 1.0.",
      },
      {
        id: "transcripts.user",
        kind: "transcript",
        scope: "user",
        class: "accumulated",
        access: "write",
        at: [{ base: "root:config", path: "projects" }],
        shape: "items",
        layout: "{project}/{session}.jsonl",
        format: "jsonl",
        keyedBy: [
          { segment: "project", identity: "cwd", encoding: "claude-path-v1" },
          { segment: "session", identity: "session-id", encoding: "identity" },
        ],
        session: {
          sessionId: [{ from: "path", segment: "session" }],
          cwd: [{ from: "record", select: { firstLines: 25 }, pointer: "/cwd", accept: "absolute-path" }],
          model: [
            {
              from: "record",
              select: { where: { pointer: "/type", equals: "assistant" } },
              pointer: "/message/model",
              pick: "latest",
            },
          ],
        },
        confidence: "unverified",
        sources: [],
        note: "NEEDS VERIFICATION.",
      },
      {
        id: "credentials.user",
        kind: "credentials",
        scope: "user",
        class: "secret",
        access: "read-write",
        at: [{ base: "root:config", path: "auth.json" }],
        shape: "file",
        format: "json",
        confidence: "unverified",
        note: "NEEDS VERIFICATION.",
      },
    ],
    unsupported: [{ kind: "command", scopes: ["user", "project"], reason: "No commands.", use: "skill" }],
    cli: { names: ["demo"] },
    sources: ["https://example.com/"],
  };
  return {
    files: [
      { file: "harnesses/shared.json", data: shared },
      { file: "harnesses/demo.json", data: demo },
    ],
    encodings: readJson("encodings.json"),
  };
}

export function entry(data: Json, id: string): Json {
  const found = data.paths.find((p: Json) => p.id === id);
  if (!found) throw new Error(`fixture has no entry ${id}`);
  return found;
}
