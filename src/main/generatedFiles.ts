import { lstat, readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { BUILD_SCRIPT, compiledFile, HASHED, SESSION, taggedByCargo } from "./cargoArtifacts";

/** Dedicated tool directories. Installed packages can contain entire repositories and symlinks. */
const CACHES = new Set(["node_modules", "__pycache__", ".hypothesis", "htmlcov", ".pixi", ".ruby-lsp", ".elixir_ls"]);
export const isCacheName = (folder: string) => CACHES.has(basename(folder)) || /(^|\/)\.husky\/_\/?$/.test(folder);

const BUILD_CACHES = new Set([".next", ".turbo", ".pytest_cache", ".ruff_cache", ".mypy_cache"]);
const metadata = (name: string) => name === ".DS_Store" || (!name.startsWith(".") && name.endsWith(".tsbuildinfo"));

/** An output folder alone isn't enough evidence for a script or HTML report. */
function buildProduct(path: string, names: Set<string>, electronPath: string | undefined, assets: boolean): boolean {
  const name = basename(path);
  if (metadata(name)) return true;
  if (!/(^|\/)(out|dist|build|target)\//.test(path) || name.startsWith(".")) return false;
  if (/\.(wasm|class|jar|o|rlib|rmeta|so|dylib|dll|exe)$/.test(name)) return true;
  if (electronPath && /^(main\/(index|backend)\.js|preload\/index\.cjs)$/.test(electronPath)) return true;
  // Dates and ordinary words are common suffixes of local files. Require a bundler
  // layout as well as a hash, and stronger evidence for images and fonts.
  const hash = /-([\w-]{8})\.[^.]+$/.exec(name)?.[1];
  if (hash && !/^([a-z]+|[A-Z]+|\d+)$/.test(hash)) {
    if (electronPath && /^main\/chunks\/[^/]+\.js$/.test(electronPath)) return true;
    if (assets && /\/assets\/[^/]+\.(css|[cm]?js)$/.test(path)) return true;
    if (assets && /\/assets\/[^/]+\.(png|svg|woff2?)$/.test(path) && /[A-Z]/.test(hash) && /[a-z]/.test(hash) && /\d/.test(hash)) return true;
  }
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
  if (/^build\/[^/]+-[0-9a-f]{16}$/.test(folder)) return BUILD_SCRIPT.test(name) || ["output", "stderr", "root-output", "invoked.timestamp"].includes(name);
  return false;
}

/** Check Git's collapsed entries. Never follow links to decide what's generated. */
export async function firstLocalFile(root: string, paths: string[]): Promise<string | null> {
  const folders: { folder: string; start: number; target?: string; profile?: string; electron?: string; assets?: boolean }[] = [];
  for (const entry of paths) {
    const path = entry.replace(/\/$/, "");
    if (path.includes("\uFFFD")) return path;
    const info = await lstat(join(root, path));
    // A tracked source directory can itself be called "build". Only count output
    // directories inside the untracked part of the path.
    if (info.isDirectory()) folders.push({ folder: path, start: path.lastIndexOf("/") + 1 });
    else if (!info.isFile() || !metadata(basename(path))) return path;
  }
  let remaining = 100_000;
  while (folders.length) {
    if (--remaining < 0) return folders.at(-1)!.folder;
    const item = folders.pop()!;
    const { folder, start } = item;
    const entries = await readdir(join(root, folder), { withFileTypes: true });
    const local = entries.find((e) => e.name === ".git" || /^\.env($|\.)/.test(e.name) || e.name.includes("\uFFFD"));
    if (local) return join(folder, local.name);
    // Packages and cache internals can be huge. Keep loose local files beside packages.
    if (basename(folder) === "node_modules") {
      const loose = entries.find((e) => e.isFile() && !/^(\.package-lock\.json|\.modules\.yaml|\.pnpm-workspace-state-v1\.json|\.yarn-integrity|\.DS_Store|.+\.[cm]?js)$/.test(e.name));
      if (loose) return join(folder, loose.name);
      continue;
    }
    if (isCacheName(folder) || BUILD_CACHES.has(basename(folder))) continue;
    const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    const directories = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
    const electron = basename(folder) === "out" && ["main", "preload", "renderer"].every((d) => directories.has(d)) ? folder : item.electron;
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
        } else if (!entry.isFile() || !(await cargoProduct(area, name, names, join(root, path)))) return path;
        continue;
      }
      if (environment && [".gitignore", "pyvenv.cfg", "bin", "include", "lib", "lib64", "share", "Scripts", "Lib"].includes(name)) continue;
      if (entry.isDirectory()) {
        if (basename(folder) === ".gradle" && /^(\d+(\.\d+)+|buildOutputCleanup|vcs-\d+)$/.test(name)) continue;
        folders.push({ folder: path, start, target, electron, assets: assets && name === "assets" });
      } else {
        if (!entry.isFile()) return path;
        if (target === folder && ["CACHEDIR.TAG", ".rustc_info.json"].includes(name)) continue;
        if (!buildProduct(path.slice(start), names, electron && relative(electron, path), assets || !!item.assets)) return path;
      }
    }
  }
  return null;
}
