// Runs under the login shell's Node in the checkout being built. The script and
// packager come from the running version, even when building an older branch.
import { bundleId, buildSeal, configuredSigner, signBundle, verifySigner } from "./mac-signing.mjs";
import { appName } from "./mac-app.mjs";
import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.platform !== "darwin") throw Error("Requires macOS");
const [mode, requestedBranch, extra] = process.argv.slice(2);
const staging = mode === "--stage";
if (extra !== undefined || (staging ? !requestedBranch : mode !== "--sign" || requestedBranch !== undefined))
  throw Error("Expected --stage <branch> or --sign");
const pin = configuredSigner();
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const git = (...args) => run("git", ...args);
// Read the configured URL before any credential-bearing Git insteadOf rewrite.
const source = git("config", "--get", "remote.origin.url");
// Never put embedded credentials into an application readable by other users.
if (/^https?:\/\/[^/]*@|^[a-z]+:\/\/[^/]*:[^/]*@|[?#]/i.test(source)) throw Error("Use an origin URL without embedded credentials.");
const commit = git("rev-parse", "HEAD");
const branch = requestedBranch || git("branch", "--show-current");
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
  dir: process.cwd(), out, asar: false, name: "nimis", appBundleId: bundleId,
  electronVersion: JSON.parse(readFileSync("node_modules/electron/package.json")).version,
  icon: join(out, "nimis.icns"),
  extendInfo: {
    NSAppleEventsUsageDescription: "Nimis pauses playing music during Read aloud and resumes it afterward.",
    NSMicrophoneUsageDescription: "Nimis transcribes your voice locally for dictation.",
  },
  ignore: /^\/(?!assets(?:\/|$)|out(?:\/|$)|node_modules(?:\/|$)|package\.json$|scripts(?:\/|$))/,
});
const app = join(out, appName);
renameSync(join(folder, "nimis.app"), app);
// After extendInfo, Packager derives CFBundleDisplayName from the executable
// and CFBundleName (the app menu) from the name shared with the helpers.
// Capitalize just the main bundle labels to preserve all executable paths.
for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
  run("/usr/bin/plutil", "-replace", key, "-string", "Nimis", join(app, "Contents/Info.plist"));
}
writeFileSync(join(app, "Contents/Resources/app/build.json"), JSON.stringify({ source, commit, branch }));
run("/usr/bin/codesign", "--force", "--deep", "--sign", "-", app);
// Pre-approval builds get only a disposable seal. The installer signs
// the approved copy in its private staging directory.
if (!staging) {
  signBundle(app, pin);
  verifySigner(app, pin);
}
run("/usr/bin/codesign", "--verify", "--deep", "--strict", app);
if (staging) console.log("nimis-seal=" + buildSeal(app, pin));
console.log(app, commit);
