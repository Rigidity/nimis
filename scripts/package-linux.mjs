// Runs in the checkout being built. Like package-mac.mjs, the script and packager come from the
// running version, even when building an older branch.
import { buildInfo, electronVersion, ignore } from "./package-app.mjs";
import { appImage, desktopEntry, digest, sealFile } from "./linux-app.mjs";
import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

if (process.platform !== "linux" || process.arch !== "x64") throw Error("Requires Linux on x64");
const [mode, requestedBranch, extra] = process.argv.slice(2);
if (extra !== undefined || (mode !== undefined && (mode !== "--stage" || !requestedBranch))) throw Error("Expected nothing or --stage <branch>");
// It would leave an installed app that can't update or roll back.
if (!existsSync("scripts/install-linux.mjs")) throw Error("This branch predates the installed Linux app. Bring main into it first.");
const build = buildInfo(requestedBranch);

/** Downloads a build tool once, and checks it against the checksum pinned here on every use. */
async function tool(name, url, sha256) {
  const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "nimis-packaging");
  const file = join(cache, name + "-" + sha256.slice(0, 12));
  const matches = content => createHash("sha256").update(content).digest("hex") === sha256;
  if (existsSync(file) && matches(readFileSync(file))) return file;
  const response = await fetch(url);
  if (!response.ok) throw Error(`Couldn't download ${url}: ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  if (!matches(content)) throw Error(`${url} doesn't match its pinned checksum`);
  mkdirSync(cache, { recursive: true });
  writeFileSync(file + ".new", content, { mode: 0o755 });
  renameSync(file + ".new", file);
  return file;
}
const releases = "https://github.com/AppImage/";
const [appimagetool, runtime] = await Promise.all([
  tool("appimagetool", releases + "appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage",
    "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"),
  // Statically linked, so it needs fusermount but no libfuse2.
  tool("runtime", releases + "type2-runtime/releases/download/20251108/runtime-x86_64",
    "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"),
]);

const out = resolve("dist/linux");
rmSync(out, { recursive: true, force: true });
const [folder] = await packager({
  dir: process.cwd(), out, asar: false, name: "Nimis", executableName: "nimis", platform: "linux", arch: "x64",
  electronVersion: electronVersion(),
  // The checksums pnpm installed, pinned by the lockfile, rather than the ones published beside the download.
  download: { checksums: JSON.parse(readFileSync("node_modules/electron/checksums.json", "utf8")) },
  ignore,
});
for (const file of ["out/main/index.js", "out/main/backend.js", "out/preload/index.cjs", "out/renderer/index.html"])
  accessSync(join(folder, "resources/app", file));
symlinkSync("nimis", join(folder, "AppRun"));
copyFileSync("assets/icon-512.png", join(folder, "nimis.png"));
writeFileSync(join(folder, "nimis.desktop"), desktopEntry("nimis", "nimis"));

const app = join(out, "app");
mkdirSync(app);
// Extracted rather than mounted, so building doesn't need FUSE. A light compression level: each update builds one.
execFileSync(appimagetool, ["--appimage-extract-and-run", "--no-appstream", "--runtime-file", runtime,
  "--mksquashfs-opt", "-Xcompression-level", "--mksquashfs-opt", "3", folder, appImage(app)],
  { stdio: "inherit", env: { ...process.env, ARCH: "x86_64" } });
rmSync(folder, { recursive: true });
writeFileSync(join(app, "build.json"), JSON.stringify(build));
copyFileSync("assets/icon-512.png", join(app, "icon.png"));
for (const file of ["launch.sh", "nimis-electron.apparmor"]) copyFileSync(join("scripts/linux", file), join(app, file));
const seal = digest(app);
writeFileSync(join(app, sealFile), seal);
console.log("nimis-seal=" + seal);
console.log(app, build.commit);
