import { hash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { BUILD_SCRIPT, compiledFile, HASHED, SESSION, taggedByCargo } from "./cargoArtifacts";
import { readPreview } from "./localLink";

/** Dedicated tool directories. Installed packages can contain entire repositories and symlinks. */
const CACHES = new Set(["node_modules", "__pycache__", ".hypothesis", "htmlcov", ".pixi", ".ruby-lsp", ".elixir_ls"]);
export const isCacheName = (folder: string) => CACHES.has(basename(folder)) || /(^|\/)\.husky\/_\/?$/.test(folder);

const BUILD_CACHES = new Set([".next", ".turbo", ".pytest_cache", ".ruff_cache", ".mypy_cache"]);
const metadata = (name: string) => name === ".DS_Store" || (!name.startsWith(".") && name.endsWith(".tsbuildinfo"));

const MANIFEST = ".nimis-build.json";
const HTML_LIMIT = 1024 * 1024;
const OUTPUT = /^(?:index\.html|(?:index|backend)\.[cm]?js|(?:assets|chunks)\/[\w$.-]+\.(?:[cm]?js|css|png|svg|woff2?))$/;

interface Bundle {
  base: string;
  hashes: Map<string, string>;
  remaining: number;
}

/** Check the exact bytes, including a possible extra byte if the file grew. */
async function boundedFile(path: string, limit: number): Promise<Buffer | null> {
  let size = -1;
  const bytes = await readPreview(path, (info) => {
    if (!info.isFile() || info.size > limit) return 0;
    size = info.size;
    return size + 1;
  });
  return bytes.length === size ? bytes : null;
}

/** Never open a path from the manifest. Only compare entries found on disk,
 * and only for bundle outputs. Missing or invalid evidence keeps the checkout. */
async function bundleManifest(root: string, base: string): Promise<Bundle | null> {
  const bytes = await boundedFile(join(root, base, MANIFEST), HTML_LIMIT);
  if (!bytes) return null;
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const hashes = new Map<string, string>();
  for (const [name, value] of Object.entries(data)) {
    if (!OUTPUT.test(name) || typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) return null;
    hashes.set(name, value);
  }
  if (!hashes.size) return null;
  return { base, hashes, remaining: 32 * 1024 * 1024 };
}

/** scripts/pack-even.mjs writes this separate page after the renderer build. */
async function generatedHubPage(path: string): Promise<boolean> {
  const bytes = await boundedFile(path, HTML_LIMIT);
  if (!bytes) return false;
  const marker = /<!-- nimis-even ([a-f0-9]{64}) -->$/.exec(bytes.toString("latin1"));
  return !!marker && marker.index > 0 && hash("sha256", bytes.subarray(0, marker.index)) === marker[1];
}

function buildProduct(path: string, names: Set<string>): boolean {
  const name = basename(path);
  if (metadata(name)) return true;
  if (!/(^|\/)(out|dist|build|target)\//.test(path) || name.startsWith(".")) return false;
  if (/\.(wasm|class|jar|o|rlib|rmeta|so|dylib|dll|exe)$/.test(name)) return true;
  if (/\.(d\.ts|[cm]?js|css)\.map$/.test(name)) return true;
  return /\.(d\.ts|[cm]?js|css)$/.test(name) && (/\.min\.([cm]?js|css)$/.test(name) || names.has(name + ".map"));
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
  const folders: { folder: string; start: number; target?: string; profile?: string; bundle?: Bundle }[] = [];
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
    let bundle = item.bundle;
    if (!bundle && names.has(MANIFEST) && /(^|\/)(out|dist|build)(\/(main|renderer|preload))?$/.test(folder.slice(start))) {
      const record = await bundleManifest(root, folder);
      if (!record) return join(folder, MANIFEST);
      bundle = record;
    }
    if (bundle) {
      for (const entry of entries) {
        const path = join(folder, entry.name);
        const key = relative(bundle.base, path);
        if (entry.isDirectory() && (key === "assets" || key === "chunks")) {
          folders.push({ folder: path, start, bundle });
          continue;
        }
        if (!entry.isFile()) return path;
        if (key === MANIFEST || entry.name === ".DS_Store") continue;
        if (key === "even-hub.html" && /(^|\/)out\/renderer$/.test(folder) && await generatedHubPage(join(root, path))) continue;
        const expected = bundle.hashes.get(key);
        if (!expected) return path;
        const bytes = await boundedFile(join(root, path), key === "index.html" ? Math.min(HTML_LIMIT, bundle.remaining) : bundle.remaining);
        if (!bytes || hash("sha256", bytes) !== expected) return path;
        bundle.remaining -= bytes.length;
      }
      continue;
    }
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
        folders.push({ folder: path, start, target });
      } else {
        if (!entry.isFile()) return path;
        if (target === folder && ["CACHEDIR.TAG", ".rustc_info.json"].includes(name)) continue;
        if (!buildProduct(path.slice(start), names)) return path;
      }
    }
  }
  return null;
}
