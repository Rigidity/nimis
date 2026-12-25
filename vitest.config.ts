import { getPriority, setPriority } from "node:os";
import { defineConfig } from "vitest/config";
import { rendererConfig } from "./renderer.vite.ts";
import { BalancedShards } from "./src/test/balancedShards.ts";

// Several agents can be testing on one computer at once, so a local run takes a few cores and yields to
// everything else. The workers, and what they start, inherit the priority. CI has its machine to itself.
const local = !process.env.CI;
// Raising a priority that's already lower isn't allowed.
if (local && getPriority() < 10) setPriority(10);

export default defineConfig({
  resolve: rendererConfig.resolve,
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    globalSetup: ["src/test/tempRoot.ts"],
    setupFiles: ["src/test/setup.ts"],
    // Backend tests run git and a scripted agent; give them room on a loaded machine.
    testTimeout: 20_000,
    maxWorkers: local ? 4 : undefined,
    sequence: { sequencer: BalancedShards },
  },
});
