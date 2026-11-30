import type { Spec } from "./types.js";

const IMPLEMENTATIONS: Record<string, (value: string) => string> = {
  identity: (value) => value,
  // Every UTF-16 code unit outside [A-Za-z0-9] becomes "-". A JavaScript string is already a sequence
  // of UTF-16 code units and this regex has no `u` flag, so a non-BMP character yields two dashes.
  "claude-path-v1": (value) => value.replace(/[^A-Za-z0-9]/g, "-"),
};

/**
 * Apply a named encoding. Throws when the name is not declared in the spec's `encodings`, or is
 * declared but this loader has no implementation for it.
 */
export function encode(spec: Spec, encoding: string, value: string): string {
  if (!Object.hasOwn(spec.encodings, encoding)) {
    throw new Error(`agent-spec: unknown encoding "${encoding}"`);
  }
  const implementation = Object.hasOwn(IMPLEMENTATIONS, encoding) ? IMPLEMENTATIONS[encoding] : undefined;
  if (!implementation) {
    throw new Error(`agent-spec: encoding "${encoding}" is not implemented by this loader`);
  }
  return implementation(value);
}
