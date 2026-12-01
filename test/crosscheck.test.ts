import { describe, expect, it } from "vitest";
import { findSurface, unsupportedReason } from "../loaders/ts/src/index.js";
import {
  checkIdMap,
  compare,
  evaluate,
  normalizeTheirs,
  readInputs,
  readSpec,
  runCrosscheck,
  VERDICTS,
} from "../scripts/crosscheck.mjs";
import type { Json } from "./helpers.js";

// The loader's source, so the test needs no build. The CLI uses dist/index.js.
const loader = { findSurface, unsupportedReason };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

describe("agent-config cross-check", () => {
  const inputs: Json = readInputs();
  const spec: Json = readSpec();
  const result: Json = runCrosscheck(loader, inputs, spec);

  it("has a snapshot that says where it came from", () => {
    expect(inputs.snapshot._source.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(inputs.snapshot._source.fetched).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(inputs.snapshot.upstream.agents.length).toBeGreaterThan(0);
  });

  it("accounts for every harness and every upstream agent in the id map", () => {
    expect(checkIdMap(spec, inputs.snapshot, inputs.idMap)).toEqual([]);
    expect(inputs.idMap.map.kilo).toBe("kilocode");
    expect(inputs.idMap.map.devin).toBe("windsurf");
    expect(inputs.idMap.map["antigravity-cli"]).toBe("antigravitycli");
    expect(Object.keys(inputs.idMap.notUpstream).sort()).toEqual([
      "command-code",
      "factory",
      "goose",
      "grok",
      "kimi",
      "kiro",
      "omp",
      "zed",
    ]);
  });

  it("has no unexplained disagreement and no stale exception", () => {
    expect(result.errors).toEqual([]);
    expect(result.compared).toBeGreaterThan(0);
    expect(result.agreed + result.disagreed).toBe(result.compared);
    // Every disagreement is explained by exactly one exception.
    expect(result.explained.length).toBe(result.disagreed);
    expect(inputs.exceptions.exceptions.length).toBe(result.disagreed);
  });

  it("counts unresolved exceptions without failing on them", () => {
    const unresolved = inputs.exceptions.exceptions.filter((e: Json) => e.verdict === "unresolved");
    expect(result.unresolved.length).toBe(unresolved.length);
    expect(result.counts.unresolved).toBe(unresolved.length);
  });

  it("requires a vendor source for every verdict except unresolved", () => {
    for (const exception of inputs.exceptions.exceptions) {
      expect(VERDICTS).toContain(exception.verdict);
      if (exception.verdict !== "unresolved") expect(exception.sources.length).toBeGreaterThan(0);
      for (const source of exception.sources) expect(source).not.toContain("whit3rabbit/agent-config");
    }
  });

  it("reads upstream placeholders as {name}", () => {
    expect(normalizeTheirs("~/.claude/skills/placeholder/SKILL.md")).toBe("~/.claude/skills/{name}/SKILL.md");
    expect(normalizeTheirs("<project>/.claude/instructions/PLACEHOLDER.md")).toBe(
      "<project>/.claude/instructions/{name}.md",
    );
  });

  describe("failure modes", () => {
    const rows: Json[] = compare(spec, inputs.snapshot, inputs.idMap, loader);

    it("fails when any one exception is removed", () => {
      expect(inputs.exceptions.exceptions.length).toBeGreaterThan(0);
      for (let index = 0; index < inputs.exceptions.exceptions.length; index++) {
        const exceptions = copy(inputs.exceptions);
        const [removed] = exceptions.exceptions.splice(index, 1);
        const { errors } = evaluate(rows, exceptions);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain(
          `unexplained disagreement ${removed.harness}/${removed.kind}/${removed.scope}`,
        );
      }
    });

    it("fails on an exception for something that is not a disagreement", () => {
      const agreeing = rows.find((row) => row.agree);
      const exceptions = copy(inputs.exceptions);
      exceptions.exceptions.push({
        harness: agreeing.harness,
        kind: agreeing.kind,
        scope: agreeing.scope,
        ours: agreeing.ours,
        theirs: agreeing.theirs,
        verdict: "unresolved",
        reason: "seeded",
        sources: [],
        reviewed: "2026-01-01",
      });
      const { errors } = evaluate(rows, exceptions);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("stale exception");
      expect(errors[0]).toContain("no such disagreement");
    });

    it("fails when an exception records paths that are no longer the difference", () => {
      for (const field of ["ours", "theirs"]) {
        const exceptions = copy(inputs.exceptions);
        exceptions.exceptions[0][field] = field === "ours" ? "~/somewhere/else" : ["~/somewhere/else"];
        const { errors } = evaluate(rows, exceptions);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain("stale exception");
      }
    });

    it("fails when upstream changes a path we agreed on", () => {
      const snapshot = copy(inputs.snapshot);
      const claude = snapshot.upstream.agents.find((agent: Json) => agent.id === "claude");
      claude.surfaces.mcp.scopes.global.config_files = ["~/.claude/mcp.json"];
      const { errors } = evaluate(compare(spec, snapshot, inputs.idMap, loader), inputs.exceptions);
      expect(errors).toEqual([
        "unexplained disagreement claude/mcp/user: ours ~/.claude.json, theirs ~/.claude/mcp.json",
      ]);
    });

    it("fails on a sourceless ours-correct, an unknown verdict, and upstream cited as a source", () => {
      const seeded: [string, (exception: Json) => void][] = [
        [
          "needs at least one vendor source",
          (e) => {
            e.verdict = "ours-correct";
            e.sources = [];
          },
        ],
        [
          "verdict must be one of",
          (e) => {
            e.verdict = "theirs-wrong";
          },
        ],
        [
          "upstream itself cannot be a source",
          (e) => {
            e.sources = ["https://github.com/whit3rabbit/agent-config/blob/main/schema/agents.json"];
          },
        ],
        [
          "needs a reason",
          (e) => {
            e.reason = " ";
          },
        ],
      ];
      for (const [message, mutate] of seeded) {
        const exceptions = copy(inputs.exceptions);
        mutate(exceptions.exceptions[0]);
        const { errors } = evaluate(rows, exceptions);
        expect(errors.some((error: string) => error.includes(message))).toBe(true);
      }
    });

    it("fails when a harness or an upstream agent is missing from the id map", () => {
      const idMap = copy(inputs.idMap);
      delete idMap.notUpstream.zed;
      delete idMap.upstreamOnly.roo;
      const errors = checkIdMap(spec, inputs.snapshot, idMap);
      expect(errors).toHaveLength(2);
      expect(errors.join("\n")).toContain('harness "zed"');
      expect(errors.join("\n")).toContain('upstream agent "roo"');
    });
  });
});
