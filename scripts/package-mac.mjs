// Runs under the login shell's Node in the checkout being built. The script and
// packager come from the running version, even when building an older branch.
import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.platform !== "darwin") throw Error("Requires macOS");
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const git = (...args) => run("git", ...args);
// Read the configured URL before any credential-bearing Git insteadOf rewrite.
const source = git("config", "--get", "remote.origin.url");
// Never put embedded credentials into an application readable by other users.
if (/^https?:\/\/[^/]*@|^[a-z]+:\/\/[^/]*:[^/]*@|[?#]/i.test(source)) throw Error("Use an origin URL without embedded credentials.");
const commit = git("rev-parse", "HEAD");
const branch = process.argv[2] || git("branch", "--show-current");
const out = resolve("dist/mac");
rmSync(out, { recursive: true, force: true });
const icons = join(out, "nimis.iconset");
mkdirSync(icons, { recursive: true });
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    run("sips", "-Z", String(size * scale), "assets/icon-512.png", "--out",
      join(icons, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`));
  }
}
run("iconutil", "-c", "icns", icons);
const [folder] = await packager({
  dir: process.cwd(), out, asar: false, name: "nimis", appBundleId: "com.rigidity.nimis",
  electronVersion: JSON.parse(readFileSync("node_modules/electron/package.json")).version,
  icon: join(out, "nimis.icns"),
  extendInfo: {
    NSAppleEventsUsageDescription: "Nimis pauses playing music during Read aloud and resumes it afterward.",
    NSMicrophoneUsageDescription: "Nimis transcribes your voice locally for dictation.",
  },
  ignore: /^\/(?!assets(?:\/|$)|out(?:\/|$)|node_modules(?:\/|$)|package\.json$|scripts(?:\/|$))/,
});
const app = join(out, "nimis.app");
renameSync(join(folder, "nimis.app"), app);
writeFileSync(join(app, "Contents/Resources/app/build.json"), JSON.stringify({ source, commit, branch }));
run("/usr/bin/codesign", "--force", "--deep", "--sign", "-", app);
run("/usr/bin/codesign", "--verify", "--deep", "--strict", app);
console.log(app, commit);
