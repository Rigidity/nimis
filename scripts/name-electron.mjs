// Names the Electron app bundle "Nimis" on macOS. nimis runs unpackaged from
// node_modules/electron/dist/Electron.app, and macOS takes the name in the menu bar, the Dock,
// the app switcher and Activity Monitor from that bundle's Info.plist, not from anything the app
// can set at runtime. Runs after Electron's own postinstall downloads the bundle.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "Nimis";

if (process.platform === "darwin") {
  const electron = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "electron");
  const pathFile = join(electron, "path.txt");
  // path.txt is "Electron.app/Contents/MacOS/Electron"; the bundle is its first part.
  const bundle = existsSync(pathFile) ? join(electron, "dist", readFileSync(pathFile, "utf8").trim().split("/")[0]) : null;
  const plist = bundle && join(bundle, "Contents", "Info.plist");
  if (!plist || !existsSync(plist)) {
    console.warn("[nimis] No Electron app bundle to name; it keeps the name Electron.");
  } else {
    for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
      execFileSync("plutil", ["-replace", key, "-string", NAME, plist]);
    }
    execFileSync("plutil", ["-replace", "NSAppleEventsUsageDescription", "-string", "Nimis pauses playing music during Read aloud and resumes it afterward.", plist]);
    // The signature covers Info.plist, so sign the bundle again (ad hoc, as Electron ships it).
    execFileSync("codesign", ["--force", "--sign", "-", bundle], { stdio: "ignore" });
    // Launch Services caches bundle names; have it read this one again. Best effort.
    const lsregister =
      "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    try {
      execFileSync(lsregister, ["-f", bundle], { stdio: "ignore" });
    } catch {
      // A stale name in Launch Services only lasts until it notices the change itself.
    }
  }
}
