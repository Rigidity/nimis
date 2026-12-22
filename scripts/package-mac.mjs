// Runs under the login shell's Node in the checkout being built. The script and
// packager come from the running version, even when building an older branch.
import { bundleId, buildSeal, configuredSigner, signBundle, verifySigner } from "./mac-signing.mjs";
import { appName } from "./mac-app.mjs";
import { buildInfo, electronVersion, ignore } from "./package-app.mjs";
import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import { accessSync, constants, copyFileSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.platform !== "darwin") throw Error("Requires macOS");
const [mode, requestedBranch, extra] = process.argv.slice(2);
const staging = mode === "--stage";
if (extra !== undefined || (staging ? !requestedBranch : mode !== "--sign" || requestedBranch !== undefined))
  throw Error("Expected --stage <branch> or --sign");
const pin = configuredSigner();
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const build = buildInfo(requestedBranch);
const out = resolve("dist/mac");
rmSync(out, { recursive: true, force: true });
const icons = join(out, "nimis.iconset");
mkdirSync(icons, { recursive: true });
// macOS 26 puts a gray tile behind any 16 and 32 pixel images here. Without them it scales down a larger one.
copyFileSync("assets/icon.png", join(icons, "icon_32x32@2x.png"));
for (const [name, pixels] of [["128x128", 128], ["128x128@2x", 256], ["256x256", 256],
  ["256x256@2x", 512], ["512x512", 512], ["512x512@2x", 1024]])
  run("sips", "-Z", String(pixels), "assets/icon-512.png", "--out", join(icons, `icon_${name}.png`));
run("iconutil", "-c", "icns", icons);
const [folder] = await packager({
  dir: process.cwd(), out, asar: false, name: "Nimis", executableName: "nimis", appBundleId: bundleId,
  electronVersion: electronVersion(),
  icon: join(out, "nimis.icns"),
  extendInfo: {
    NSAppleEventsUsageDescription: "Nimis pauses playing music during Read aloud and resumes it afterward.",
    NSMicrophoneUsageDescription: "Nimis transcribes your voice locally for dictation.",
  },
  ignore,
});
const app = join(out, appName);
renameSync(join(folder, appName), app);
// Packager uses name for CFBundleName and the helpers, but executableName for the display label.
run("/usr/bin/plutil", "-replace", "CFBundleDisplayName", "-string", "Nimis", join(app, "Contents/Info.plist"));

// Electron derives helper paths from CFBundleName and compares them byte-for-byte
// with the canonical executable paths, even on case-insensitive volumes.
const contents = realpathSync.native(join(app, "Contents"));
const info = (dir, key) => run("/usr/bin/plutil", "-extract", key, "raw", join(dir, "Info.plist"));
function checkExecutable(dir, name) {
  const path = join(dir, "MacOS", name);
  if (info(dir, "CFBundleExecutable") !== name || realpathSync.native(path) !== path)
    throw Error("Unexpected macOS executable name or casing: " + path);
  accessSync(path, constants.X_OK);
}
checkExecutable(contents, "nimis");
const name = info(contents, "CFBundleName");
for (const suffix of ["", " (GPU)", " (Plugin)", " (Renderer)"]) {
  const helper = name + " Helper" + suffix;
  checkExecutable(join(contents, "Frameworks", helper + ".app", "Contents"), helper);
}
writeFileSync(join(app, "Contents/Resources/app/build.json"), JSON.stringify(build));
run("/usr/bin/codesign", "--force", "--deep", "--sign", "-", app);
// Pre-approval builds get only a disposable seal. The installer signs
// the approved copy in its private staging directory.
if (!staging) {
  signBundle(app, pin);
  verifySigner(app, pin);
}
run("/usr/bin/codesign", "--verify", "--deep", "--strict", app);
if (staging) console.log("nimis-seal=" + buildSeal(app, pin));
console.log(app, build.commit);
