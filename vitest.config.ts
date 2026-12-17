import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    // node:sqlite (used only by the test SQLite stand-in) prints an ExperimentalWarning on Node 22.
    execArgv: ["--disable-warning=ExperimentalWarning"],
  },
});
