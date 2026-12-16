import bundle from "../../../bundle/harnesses.json" with { type: "json" };
import type { Spec } from "./types.js";

export { encode } from "./encode.js";
export {
  findSurface,
  itemPath,
  relocatingVars,
  resolveCliCandidates,
  resolvePaths,
  resolveRoot,
  unsupportedReason,
} from "./resolve.js";
export type * from "./types.js";

/** The only spec major this loader reads. */
export const SPEC_MAJOR = 1;

/**
 * Check that `json` is a spec this loader can read and return it. Only the version and the top-level
 * shape are checked: data is validated by the JSON Schema and the invariant linter at authoring time,
 * and unknown fields or enum values are tolerated at resolve time.
 */
export function parseSpec(json: unknown): Spec {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("agent-spec: a spec must be an object");
  }
  const { specVersion, encodings: encodingDefs, harnesses } = json as Record<string, unknown>;
  if (typeof specVersion !== "string" || !/^\d+(\.|$)/.test(specVersion)) {
    throw new Error("agent-spec: a spec needs a specVersion string");
  }
  const major = Number.parseInt(specVersion, 10);
  if (major !== SPEC_MAJOR) {
    throw new Error(
      `agent-spec: specVersion ${specVersion} is not supported (this loader reads ${SPEC_MAJOR}.x)`,
    );
  }
  if (typeof harnesses !== "object" || harnesses === null || Array.isArray(harnesses)) {
    throw new Error("agent-spec: a spec needs a harnesses object");
  }
  if (
    encodingDefs !== undefined &&
    (typeof encodingDefs !== "object" || encodingDefs === null || Array.isArray(encodingDefs))
  ) {
    throw new Error("agent-spec: encodings must be an object");
  }
  return {
    ...(json as object),
    specVersion,
    encodings: (encodingDefs ?? {}) as Spec["encodings"],
    harnesses: harnesses as Spec["harnesses"],
  };
}

let bundled: Spec | undefined;

/**
 * The spec data shipped with this package: bundle/harnesses.json, which scripts/build-bundle.mjs
 * generates from harnesses/*.json, cli-search.json and encodings.json. The build inlines it, so this reads no file at
 * run time.
 */
export function loadSpec(): Spec {
  bundled ??= parseSpec(bundle);
  return bundled;
}
