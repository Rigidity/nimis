import { fileURLToPath } from "node:url";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import { buildManifest } from "./scripts/buildManifest";
import { rendererConfig } from "./renderer.vite";

const shared = { "@shared": fileURLToPath(new URL("./src/shared", import.meta.url)) };

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), buildManifest()],
    resolve: { alias: shared },
    // The backend runs in a utility process of its own (src/main/backendProcess.ts), started from out/main/backend.js.
    build: { rollupOptions: { input: { index: "src/main/index.ts", backend: "src/main/backendProcess.ts" } } },
  },
  preload: {
    plugins: [externalizeDepsPlugin(), buildManifest()],
    resolve: { alias: shared },
    build: { rollupOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } } },
  },
  renderer: {
    ...rendererConfig,
    plugins: [...rendererConfig.plugins, buildManifest()],
    build: {
      // Phones download the page over the network, and again after each update that changes it.
      minify: true,
      // Minifying the styles for this build's Chromium would drop the -webkit- rules Safari needs.
      cssMinify: false,
      // Function names, for the error page's stack and the performance monitor.
      rolldownOptions: { output: { keepNames: true } },
    },
  },
});
