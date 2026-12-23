import { defineConfig } from "vitest/config";
import { rendererConfig } from "./renderer.vite.ts";

export default defineConfig({
  resolve: rendererConfig.resolve,
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    globalSetup: ["src/test/tempRoot.ts"],
    setupFiles: ["src/test/setup.ts"],
    // Backend tests run git and a scripted agent; give them room on a loaded machine.
    testTimeout: 20_000,
  },
});
