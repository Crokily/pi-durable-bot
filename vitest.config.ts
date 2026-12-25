import { configDefaults, defineConfig } from "vitest/config";
import { TEST_MS } from "./test/support/limits.ts";

export default defineConfig({
  test: {
    globalSetup: ["test/support/environment.ts"],
    setupFiles: ["test/support/patience.ts"],
    testTimeout: TEST_MS,
    forceRerunTriggers: [...configDefaults.forceRerunTriggers, "**/package-lock.json"],
  },
});
