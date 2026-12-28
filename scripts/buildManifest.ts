import { hash } from "node:crypto";
import type { Plugin } from "vite";

/** Record only what the bundler emitted. Scanning the output directory could
 * accidentally include a local report or screenshot alongside the build. */
export function buildManifest(): Plugin {
  return {
    name: "nimis-build-manifest",
    apply: "build",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const hashes: Record<string, string> = {};
        for (const file of Object.values(bundle)) {
          hashes[file.fileName] = hash("sha256", file.type === "chunk" ? file.code : file.source);
        }
        this.emitFile({ type: "asset", fileName: ".nimis-build.json", source: JSON.stringify(hashes) });
      },
    },
  };
}
