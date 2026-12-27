import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";

/** Dedicated tool directories. Installed packages can contain entire repositories and symlinks. */
const CACHES = new Set(["node_modules", "__pycache__", ".hypothesis", "htmlcov", ".pixi", ".ruby-lsp", ".elixir_ls"]);
const BUILD_CACHES = new Set([".next", ".turbo", ".gradle", ".pytest_cache", ".ruff_cache", ".mypy_cache"]);

export const isCacheName = (folder: string) => CACHES.has(basename(folder)) || /(^|\/)\.husky\/_\/?$/.test(folder);

// Generic output folders can also hold local settings, reports or entire other checkouts.
// Only recognize common build products there.
function generatedFile(path: string): boolean {
  const name = basename(path);
  if (name === ".DS_Store" || (!name.startsWith(".") && name.endsWith(".tsbuildinfo"))) return true;
  if (/(^|\/)target\/.*\/(deps|examples)\//.test(path)) {
    // Tests also write next to the executable. A screenshot or report here is local work.
    return /-[0-9a-f]{16}(\.(d|rlib|rmeta|a|so|dll|dylib|exe))?$/.test(name) || /\.rcgu\.(o|dwo)$/.test(name);
  }
  if (!/(^|\/)(out|dist|build|target)\//.test(path) || name.startsWith(".")) return false;
  if (/\/assets\/[^/]+-[\w-]{8}\.(png|svg|woff2?)$/.test(path)) return true;
  return name === "index.html" || /\.(([cm]?js|css|d\.ts)(\.map)?|wasm|class|jar|o|rlib|rmeta|so|dylib|dll|exe)$/.test(name);
}

/** Check Git's collapsed, project-ignored entries without following links or reading file contents. */
export async function generatedOnly(root: string, paths: string[]): Promise<boolean> {
  const folders: { folder: string; start: number }[] = [];
  for (const entry of paths) {
    const path = entry.replace(/\/$/, "");
    if (path.includes("\uFFFD")) return false;
    const info = await lstat(join(root, path));
    // A tracked source directory can itself be called "build". Only count output
    // directories inside the untracked part of the path.
    if (info.isDirectory()) folders.push({ folder: path, start: path.lastIndexOf("/") + 1 });
    else if (!info.isFile() || !generatedFile(basename(path))) return false;
  }
  let remaining = 100_000;
  while (folders.length) {
    if (--remaining < 0) return false;
    const { folder, start } = folders.pop()!;
    const entries = await readdir(join(root, folder), { withFileTypes: true });
    if (entries.some((e) => e.name === ".git" || /^\.env($|\.)/.test(e.name))) return false;
    // A Gradle user home can include signing credentials and startup scripts.
    if (basename(folder) === ".gradle" && entries.some((e) => e.name === "gradle.properties" || e.name.startsWith("init."))) return false;
    if (isCacheName(folder) || BUILD_CACHES.has(basename(folder))) continue;
    const has = (name: string) => entries.some((e) => e.name === name && e.isFile());
    const environment = has("pyvenv.cfg");
    const target = basename(folder) === "target" && has("CACHEDIR.TAG");
    const profile = /(^|\/)target\/([^/]+\/)?[^/]+$/.test(folder.slice(start)) && has(".cargo-lock");
    for (const entry of entries) {
      const name = entry.name;
      if (name.includes("\uFFFD")) return false;
      const path = join(folder, name);
      if (environment && [".gitignore", "pyvenv.cfg", "bin", "include", "lib", "lib64", "share", "Scripts", "Lib"].includes(name)) continue;
      if (entry.isDirectory()) {
        if (profile && [".fingerprint", "build", "incremental"].includes(name)) continue;
        folders.push({ folder: path, start });
      } else {
        if (!entry.isFile()) return false;
        if (target && ["CACHEDIR.TAG", ".rustc_info.json"].includes(name)) continue;
        if (profile && name === ".cargo-lock") continue;
        if (profile && name.endsWith(".d") && has(name.slice(0, -2))) continue;
        if (profile && /^[\w-]+$/.test(name) && ((await lstat(join(root, path))).mode & 0o111)) continue;
        if (!generatedFile(path.slice(start))) return false;
      }
    }
  }
  return true;
}
