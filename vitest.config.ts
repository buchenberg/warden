import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Point WARDEN_CONFIG at a file that never exists: the subprocess-based
// tests inherit it, so they can never read a developer's real
// ~/.warden/config.json (a missing file loads as no settings).
const testWardenConfig = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "tests",
  "warden-config-for-tests.json",
);

export default defineConfig({
  test: {
    environment: "node",
    env: { WARDEN_CONFIG: testWardenConfig },
    include: ["tests/**/*.test.ts"],
    // Integration tests spawn the real CLI; they need more headroom than units.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts", "src/**/*.tsx"],
    },
  },
});
