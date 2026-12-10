// Vite settings for the renderer, shared by the Electron build (electron.vite.config.ts)
// and the browser sandbox (src/sandbox/server.ts) so both resolve and style the UI the same way.
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export const rendererRoot = path("./src/renderer");

export const rendererConfig = {
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@shared": path("./src/shared"),
      "@": path("./src/renderer/src"),
    },
  },
};
