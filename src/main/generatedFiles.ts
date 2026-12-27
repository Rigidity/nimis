import { hash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { BUILD_SCRIPT, compiledFile, HASHED, SESSION, taggedByCargo } from "./cargoArtifacts";
import { readPreview } from "./localLink";

/** Dedicated tool directories. Installed packages can contain entire repositories and symlinks. */
const CACHES = new Set(["node_modules", "__pycache__", ".hypothesis", "htmlcov", ".pixi", ".ruby-lsp", ".elixir_ls"]);
export const isCacheName = (folder: string) => CACHES.has(basename(folder)) || /(^|\/)\.husky\/_\/?$/.test(folder);

const BUILD_CACHES = new Set([".next", ".turbo", ".pytest_cache", ".ruff_cache", ".mypy_cache"]);
const metadata = (name: string) => name === ".DS_Store" || (!name.startsWith(".") && name.endsWith(".tsbuildinfo"));

/** Read only real HTML script/link targets. A report that mentions a script in
 * prose or loads it from another folder isn't evidence of a generated bundle. */
function htmlAssets(text: string, available: Set<string>): string[] {
  const pending: DefaultTreeAdapterTypes.Node[] = [parse(text)];
  const names: string[] = [];
  let script = false;
  while (pending.length) {
    const node = pending.pop()!;
    if ("childNodes" in node) for (const child of node.childNodes) pending.push(child);
    if (!("tagName" in node)) continue;
    if (node.tagName === "base") return [];
    if (node.tagName !== "script" && node.tagName !== "link") continue;
    const attr = node.tagName === "script" ? "src" : "href";
    const path = node.attrs.find((a) => a.name === attr)?.value;
    const file = path && /^(?:\.?\/)?assets\/([^/]+)$/.exec(path)?.[1];
    if (!file || !available.has(file)) continue;
    if (attr === "src" && /\.[cm]?js$/.test(file) && node.attrs.some((a) => a.name === "type" && a.value === "module")) script = true;
    names.push(file);
  }
  return script ? names : [];
}

/** Follow references within a single built bundle, never arbitrary paths from the files. */
async function bundleFiles(folder: string, child: string, entryPoints: string[]): Promise<Set<string>> {
  const available = new Set<string>();
  for (const entry of await readdir(join(folder, child), { withFileTypes: true })) {
    // Chunks can have all-uppercase hashes. Keep dates and ordinary words out.
    const hash = /-([\w-]{8})\.(?:[cm]?js|css|png|svg|woff2?)$/.exec(entry.name)?.[1];
    if (entry.isFile() && hash && !/^([a-z_-]+|[\d_-]+)$/.test(hash)) available.add(entry.name);
  }
  const pending = entryPoints.map((name) => join(folder, name));
  const found = new Set<string>();
  let remaining = 32 * 1024 * 1024;
  while (pending.length) {
    const path = pending.pop()!;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      const html = basename(path) === "index.html";
      remaining -= info.size;
      if (!info.isFile() || remaining < 0 || (html && info.size > 1024 * 1024)) return new Set();
      const text = await file.readFile("utf8");
      const add = (name: string) => {
        if (found.has(name) || !available.has(name)) return;
        found.add(name);
        if (/\.(?:[cm]?js|css)$/.test(name)) pending.push(join(folder, child, name));
      };
      if (html) {
        for (const name of htmlAssets(text, available)) add(name);
      } else {
        const prefix = dirname(path) === folder ? "./chunks/" : "./";
        for (const [, ref] of text.matchAll(/["'\x60](\.\/[\w$./-]{1,255})["'\x60]/g)) {
          if (ref?.startsWith(prefix)) add(ref.slice(prefix.length));
        }
        // Vite emits sibling worker and icon URLs without the leading "./".
        if (dirname(path) !== folder) {
          for (const [, , name] of text.matchAll(/\bnew URL\(\s*(["'\x60])([\w$.-]{1,255})\1,\s*import\.meta\.url\s*\)/g)) add(name);
        }
      }
    } finally {
      await file.close();
    }
  }
  return found;
}

/** scripts/pack-even.mjs emits a standalone page. Keep unmarked and edited copies. */
async function generatedHubPage(path: string): Promise<boolean> {
  const limit = 1024 * 1024;
  const bytes = await readPreview(path, (info) => info.isFile() && info.size <= limit ? limit + 1 : 0);
  if (bytes.length > limit) return false;
  const marker = /<!-- nimis-even ([a-f0-9]{64}) -->$/.exec(bytes.toString("latin1"));
  return !!marker && marker.index > 0 && hash("sha256", bytes.subarray(0, marker.index)) === marker[1];
}

function buildProduct(path: string, names: Set<string>, electronPath: string | undefined): boolean {
  const name = basename(path);
  if (metadata(name)) return true;
  if (!/(^|\/)(out|dist|build|target)\//.test(path) || name.startsWith(".")) return false;
  if (/\.(wasm|class|jar|o|rlib|rmeta|so|dylib|dll|exe)$/.test(name)) return true;
  if (electronPath && /^(main\/(index|backend)\.js|preload\/index\.cjs)$/.test(electronPath)) return true;
  if (name === "bundle.js") return /(^|\/)(dist|build|out)\/bundle\.js$/.test(path);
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
  const folders: { folder: string; start: number; target?: string; profile?: string; electron?: string; bundle?: Set<string> }[] = [];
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
    const electronPath = electron && relative(electron, folder);
    const web = /(^|\/)(out|dist|build)$/.test(folder.slice(start)) || electronPath === "renderer";
    let assets: Set<string> | undefined;
    if (web && names.has("index.html") && directories.has("assets")) {
      assets = await bundleFiles(join(root, folder), "assets", ["index.html"]);
      if (![...assets].some((name) => /\.[cm]?js$/.test(name))) return join(folder, "index.html");
    }
    const chunks = electronPath === "main" && directories.has("chunks")
      ? await bundleFiles(join(root, folder), "chunks", ["index.js", "backend.js"].filter((name) => names.has(name)))
      : undefined;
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
        const bundle = name === "assets" ? assets : name === "chunks" ? chunks : undefined;
        folders.push({ folder: path, start, target, electron, bundle });
      } else {
        if (!entry.isFile()) return path;
        if (target === folder && ["CACHEDIR.TAG", ".rustc_info.json"].includes(name)) continue;
        if ((assets && name === "index.html") || item.bundle?.has(name)) continue;
        if (assets && electronPath === "renderer" && name === "even-hub.html" && await generatedHubPage(join(root, path))) continue;
        if (!buildProduct(path.slice(start), names, electron && relative(electron, path))) return path;
      }
    }
  }
  return null;
}
