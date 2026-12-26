// Names the Electron app bundle "Nimis" on macOS. nimis runs unpackaged from
// node_modules/electron/dist/Electron.app, and macOS takes the name in the menu bar, the Dock,
// the app switcher and Activity Monitor from that bundle's Info.plist, not from anything the app
// can set at runtime. Runs after Electron's own postinstall downloads the bundle.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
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

// Linux: Chromium's sandbox needs unprivileged user namespaces, or a setuid-root chrome-sandbox.
// Ubuntu 23.10+ (and Mint 22) can block the first through AppArmor, and pnpm can't set up the second,
// so Electron would refuse to start. Say how to fix it rather than leave a cryptic crash.
if (process.platform === "linux") {
  const sandbox = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "electron", "dist", "chrome-sandbox");
  const read = (file) => {
    try {
      return readFileSync(file, "utf8").trim();
    } catch {
      return null;
    }
  };
  let setuid = false;
  try {
    const stat = statSync(sandbox);
    setuid = stat.uid === 0 && (stat.mode & 0o4000) !== 0;
  } catch {
    // No helper: userns is the only way.
  }
  const apparmor = read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1";
  const disabled = read("/proc/sys/kernel/unprivileged_userns_clone") === "0";
  if (setuid) {
    // Chromium falls back to the setuid helper.
  } else if (disabled) {
    console.warn("[nimis] Unprivileged user namespaces are off (kernel.unprivileged_userns_clone=0), so Electron's sandbox can't start.");
    console.warn("[nimis] Turn them on with sudo sysctl kernel.unprivileged_userns_clone=1 (see docs/linux.md).");
  } else if (apparmor && !existsSync("/etc/apparmor.d/nimis-electron")) {
    console.warn("[nimis] AppArmor restricts unprivileged user namespaces here, so Electron's sandbox can't start.");
    console.warn("[nimis] Install the AppArmor profile in scripts/linux/nimis-electron.apparmor (see docs/linux.md).");
  }
}
