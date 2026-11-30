import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "loaders/ts/**/*.test.ts"],
    passWithNoTests: true,
  },
});
