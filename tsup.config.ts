import { defineConfig } from "tsup";

// The TypeScript loader lives in loaders/ts/src. `pnpm run build` skips the
// build until loaders/ts/src/index.ts exists (see scripts/run-if-exists.mjs).
// Declarations come from `tsc -p tsconfig.build.json`: tsup's dts plugin needs
// the TypeScript compiler API, which TypeScript 7 does not ship.
export default defineConfig({
  entry: ["loaders/ts/src/index.ts"],
  format: ["esm"],
  target: "node20",
  outDir: "dist",
  dts: false,
  clean: true,
  sourcemap: true,
});
