import { configDefaults, defineConfig } from "vitest/config";
import { TEST_MS } from "./test/support/limits.ts";
import { relatedToWhatTestsUse } from "./test/support/related.ts";

export default defineConfig({
  plugins: [relatedToWhatTestsUse()],
  test: {
    globalSetup: ["test/support/environment.ts"],
    setupFiles: ["test/support/patience.ts"],
    testTimeout: TEST_MS,
    forceRerunTriggers: [...configDefaults.forceRerunTriggers, "**/package-lock.json"],
  },
});
