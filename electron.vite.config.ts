import { fileURLToPath } from "node:url";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import { rendererConfig } from "./renderer.vite";

const shared = { "@shared": fileURLToPath(new URL("./src/shared", import.meta.url)) };

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: shared },
    // The backend runs in a utility process of its own (src/main/backendProcess.ts), started from out/main/backend.js.
    build: { rollupOptions: { input: { index: "src/main/index.ts", backend: "src/main/backendProcess.ts" } } },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: shared },
    build: { rollupOptions: { input: { index: "src/preload/index.ts", incognito: "src/preload/incognito.ts" }, output: { format: "cjs", entryFileNames: "[name].cjs" } } },
  },
  renderer: {
    ...rendererConfig,
    build: { rollupOptions: { input: { index: "src/renderer/index.html", incognito: "src/renderer/incognito.html" } } },
  },
});
