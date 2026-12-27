import { lstat, readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { compiledFile, HASHED, SESSION, taggedByCargo } from "./cargoArtifacts";

/** Dedicated tool directories. Installed packages can contain entire repositories and symlinks. */
const CACHES = new Set(["node_modules", "__pycache__", ".hypothesis", "htmlcov", ".pixi", ".ruby-lsp", ".elixir_ls"]);
export const isCacheName = (folder: string) => CACHES.has(basename(folder)) || /(^|\/)\.husky\/_\/?$/.test(folder);

const BUILD_CACHES = new Set([".next", ".turbo", ".pytest_cache", ".ruff_cache", ".mypy_cache"]);
const metadata = (name: string) => name === ".DS_Store" || (!name.startsWith(".") && name.endsWith(".tsbuildinfo"));

/** An output folder alone isn't enough evidence for a script or HTML report. */
function buildProduct(path: string, names: Set<string>, electron: boolean, assets: boolean): boolean {
  const name = basename(path);
  if (metadata(name)) return true;
  if (!/(^|\/)(out|dist|build|target)\//.test(path) || name.startsWith(".")) return false;
  if (/\.(wasm|class|jar|o|rlib|rmeta|so|dylib|dll|exe)$/.test(name)) return true;
  if (electron && /\/(main\/(index|backend)\.js|preload\/index\.cjs|main\/chunks\/[^/]+-[\w-]{8}\.js)$/.test(path)) return true;
  if (assets && /\/assets\/[^/]+-[\w-]{8}\.([cm]?js|css)$/.test(path)) return true;
  // A date or ordinary word after a dash is common in screenshots and original artwork.
  const hash = /\/assets\/[^/]+-([\w-]{8})\.(png|svg|woff2?)$/.exec(path)?.[1];
  if (assets && hash && /[A-Z]/.test(hash) && /[a-z]/.test(hash) && /\d/.test(hash)) return true;
  if (name === "index.html") return assets && /(^|\/)(out|dist|build|renderer)\/index\.html$/.test(path);
  if (name === "bundle.js") return true;
  if (/\.(d\.ts|[cm]?js|css)\.map$/.test(name)) return true;
  return /\.(d\.ts|[cm]?js|css)$/.test(name) && (name.includes(".min.") || names.has(name + ".map"));
}

/** Inside a tagged Cargo target, check the profile's contents, including where tests write beside binaries. */
async function cargoProduct(folder: string, name: string, names: Set<string>, path: string): Promise<boolean> {
  if (!folder) {
    if (name === ".cargo-lock" || /\.(rlib|rmeta|a|so|dylib|dll|exe|wasm)$/.test(name)) return true;
    if (name.endsWith(".d")) return ["", ".rlib", ".a", ".so", ".dylib", ".dll", ".exe", ".wasm"].some((suffix) => names.has(name.slice(0, -2) + suffix));
    return /^[\w-]+$/.test(name) && names.has(name + ".d") && !!((await lstat(path)).mode & 0o111);
  }
  if (/^(deps|examples|build\/[^/]+\/[0-9a-f]{16}\/out)$/.test(folder)) return compiledFile(name, names);
  if (/^incremental\/[^/]+-[0-9a-z]{10,13}$/.test(folder)) return SESSION.test(name);
  if (/^build\/[^/]+\/[0-9a-f]{16}\/run$/.test(folder)) return ["stdout", "stderr", "invoked.timestamp"].includes(name);
  if (/^build\/[^/]+-[0-9a-f]{16}$/.test(folder)) return /^build[-_]script[-_]build(-[0-9a-f]{16})?(\.d)?$/.test(name) || ["output", "stderr", "root-output", "invoked.timestamp"].includes(name);
  return false;
}

/** Check Git's collapsed entries. Never follow links to decide what's generated. */
export async function generatedOnly(root: string, paths: string[]): Promise<boolean> {
  const folders: { folder: string; start: number; target?: string; profile?: string; electron?: boolean; assets?: boolean }[] = [];
  for (const entry of paths) {
    const path = entry.replace(/\/$/, "");
    if (path.includes("\uFFFD")) return false;
    const info = await lstat(join(root, path));
    // A tracked source directory can itself be called "build". Only count output
    // directories inside the untracked part of the path.
    if (info.isDirectory()) folders.push({ folder: path, start: path.lastIndexOf("/") + 1 });
    else if (!info.isFile() || !metadata(basename(path))) return false;
  }
  let remaining = 100_000;
  while (folders.length) {
    if (--remaining < 0) return false;
    const item = folders.pop()!;
    const { folder, start } = item;
    const entries = await readdir(join(root, folder), { withFileTypes: true });
    if (entries.some((e) => e.name === ".git" || /^\.env($|\.)/.test(e.name) || e.name.includes("\uFFFD"))) return false;
    // Packages and cache internals can be huge. Keep loose local files beside packages.
    if (basename(folder) === "node_modules") {
      if (entries.some((e) => e.isFile() && !/^(\.package-lock\.json|\.modules\.yaml|\.pnpm-workspace-state-v1\.json|\.yarn-integrity|\.DS_Store|.+\.[cm]?js)$/.test(e.name))) return false;
      continue;
    }
    if (isCacheName(folder) || BUILD_CACHES.has(basename(folder))) continue;
    const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    const directories = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
    const electron = item.electron || (basename(folder) === "out" && ["main", "preload", "renderer"].every((d) => directories.has(d)));
    const assets = names.has("index.html") && directories.has("assets");
    const environment = names.has("pyvenv.cfg");
    const target = basename(folder) === "target" && names.has("CACHEDIR.TAG") && (await taggedByCargo(join(root, folder))) ? folder : item.target;
    const profile = target && names.has(".cargo-lock") && relative(target, folder).split("/").length <= 2 ? folder : item.profile;
    const area = profile && relative(profile, folder);
    for (const entry of entries) {
      const name = entry.name;
      const path = join(folder, name);
      if (area !== undefined) {
        if (entry.isDirectory()) {
          if (area === ".fingerprint" && HASHED.test(name)) continue;
          if (/^build\/[^/]+\/[0-9a-f]{16}$/.test(area) && name === "fingerprint") continue;
          if (/^incremental\/[^/]+-[0-9a-z]{10,13}$/.test(area) && SESSION.test(name)) continue;
          folders.push({ folder: path, start, target, profile });
        } else if (!entry.isFile() || !(await cargoProduct(area, name, names, join(root, path)))) return false;
        continue;
      }
      if (environment && [".gitignore", "pyvenv.cfg", "bin", "include", "lib", "lib64", "share", "Scripts", "Lib"].includes(name)) continue;
      if (entry.isDirectory()) {
        if (basename(folder) === ".gradle" && /^(\d+(\.\d+)+|buildOutputCleanup|vcs-\d+)$/.test(name)) continue;
        folders.push({ folder: path, start, target, electron, assets: assets && name === "assets" });
      } else {
        if (!entry.isFile()) return false;
        if (target === folder && ["CACHEDIR.TAG", ".rustc_info.json"].includes(name)) continue;
        if (!buildProduct(path.slice(start), names, electron, assets || !!item.assets)) return false;
      }
    }
  }
  return true;
}
