// The installed Linux app's folder: the AppImage, beside what has to be readable without mounting it.
// install-linux.mjs moves the folder into place whole.
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const appImage = app => join(app, "Nimis.AppImage");
/** The folder's checksum, in a file of its own that the checksum leaves out. */
export const sealFile = "seal";
const files = ["Nimis.AppImage", "build.json", "icon.png", "launch.sh", "nimis-electron.apparmor"];

/** One checksum over the name, permissions and content of everything in the folder. */
export function digest(app) {
  const hash = createHash("sha256");
  for (const name of readdirSync(app).sort()) {
    if (name === sealFile) continue;
    const path = join(app, name);
    const stat = lstatSync(path);
    if (!stat.isFile()) throw Error("Unexpected entry in the package: " + path);
    hash.update(JSON.stringify([name, stat.mode & 0o777, stat.size]));
    hash.update(readFileSync(path));
  }
  return "sha256:" + hash.digest("hex");
}

/** Checks a complete, unmodified package: the approved one, or by default the one it was sealed as. */
export function validate(app, commit, approved = readFileSync(join(app, sealFile), "utf8").trim()) {
  if (!lstatSync(app).isDirectory()) throw Error(`Expected an app folder at ${app}`);
  for (const file of files) accessSync(join(app, file));
  accessSync(appImage(app), constants.X_OK);
  if (commit && JSON.parse(readFileSync(join(app, "build.json"), "utf8")).commit !== commit) throw Error("Build changed since approval");
  if (digest(app) !== approved) throw Error(`${app} doesn't match its checksum`);
}

/** The menu entry. Its name and StartupWMClass match the window's class, so the panel groups them. */
export function desktopEntry(command, icon) {
  if (/[\n\r]/.test(command + icon)) throw Error("Unsupported characters in the install path");
  // Quoted for Exec, then escaped again as any string value is. A literal % is %%.
  const exec = command.replace(/["`$\\]/g, "\\$&").replaceAll("\\", "\\\\").replaceAll("%", "%%");
  return `[Desktop Entry]
Type=Application
Name=Nimis
Comment=Run and follow coding agents
Exec="${exec}"
Icon=${icon.replaceAll("\\", "\\\\")}
Terminal=false
Categories=Development;
StartupWMClass=Nimis
StartupNotify=true
`;
}
