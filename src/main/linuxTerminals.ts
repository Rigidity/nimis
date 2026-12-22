import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { type OpenAppPreset, openPresets } from "@shared/openIn";
import { findOnPath } from "./commands";
import type { OpenCommand } from "./openIn";

const run = promisify(execFile);

/** An installed terminal: its file, and the arguments and environment the desktop starts it with. */
type Terminal = Pick<OpenCommand, "file" | "args" | "env">;

function find(command: string, args: string[] = []): Terminal | null {
  const file = isAbsolute(command) ? findOnPath(basename(command), dirname(command)) : findOnPath(command);
  return file ? { file, args } : null;
}

/** A desktop entry's Exec line as words, without a shell: quotes keep a word together, and field codes such as %U are dropped. */
function execWords(exec: string): string[] {
  const words = exec.match(/(?:"(?:\\.|[^"\\])*"|[^\s"])+/g) ?? [];
  return words.filter((word) => !/^%[a-z]$/i.test(word)).map((word) => word.replace(/"((?:\\.|[^"\\])*)"/g, (_, quoted: string) => quoted.replace(/\\(.)/g, "$1")));
}

/** The terminal picked in Cinnamon's Preferred Applications, which saves its desktop entry's Exec line. */
async function cinnamonTerminal(): Promise<Terminal | null> {
  if (!/cinnamon/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")) return null;
  const get = run("gsettings", ["get", "org.cinnamon.desktop.default-applications.terminal", "exec"], { timeout: 5000 });
  const { stdout } = await get.catch(() => ({ stdout: "" }));
  // Printed as a quoted string, like 'gnome-terminal'.
  const exec = /^(['"])(.*)\1$/.exec(stdout.trim())?.[2]?.replace(/\\(.)/g, "$1") ?? "";
  const words = execWords(exec);
  // Snap and hand-made entries may start the terminal as `env NAME=value terminal`.
  const env: Record<string, string> = {};
  if (words[0] && basename(words[0]) === "env") {
    words.shift();
    for (let set; (set = /^(\w+)=(.*)$/.exec(words[0] ?? "")); words.shift()) env[set[1]!] = set[2]!;
  }
  const [command, ...args] = words;
  const terminal = command ? find(command, args) : null;
  return terminal && { ...terminal, env };
}

/** The desktop's default terminal: Cinnamon's, else Debian's and Ubuntu's x-terminal-emulator. */
const defaultTerminal = async () => (await cinnamonTerminal()) ?? find("x-terminal-emulator");

async function installed({ linux }: OpenAppPreset): Promise<Terminal | null> {
  if (!linux) return null;
  return linux === "default" ? defaultTerminal() : find(linux.command);
}

/** The ids of the terminals installed on this Linux machine, for Settings. */
export async function installedTerminals(): Promise<string[]> {
  const presets = openPresets("terminal", "linux");
  const found = await Promise.all(presets.map(installed));
  return presets.filter((_, i) => found[i]).map((p) => p.id);
}

/** The arguments that start `file` in `folder`, if it's a terminal nimis knows, also behind x-terminal-emulator's link. */
function folderArgs(file: string, folder: string): string[] | undefined {
  const names = [basename(file), basename(realpathSync(file))];
  for (const { linux } of openPresets("terminal")) {
    if (typeof linux === "object" && names.includes(linux.command)) return linux.folderArgs(folder);
  }
}

/**
 * How to open `folder` in the terminal chosen in Settings on Linux. No shell is involved. Every terminal
 * starts in the folder. One nimis knows gets it as an argument too, instead of the desktop's arguments:
 * an already running terminal may open the window, and Ghostty otherwise starts in the home folder or
 * hands over to a running one, which ignores the folder.
 */
export async function linuxTerminalCommand(choice: string, folder: string): Promise<OpenCommand> {
  const presets = openPresets("terminal");
  const preset = presets.find((p) => p.id === choice) ?? presets[0]!;
  const terminal = await installed(preset);
  if (!terminal) {
    if (!preset.linux) throw new Error(`${preset.label} is only on macOS. Choose a custom terminal command in Settings.`);
    const missing = preset.linux === "default" ? "Nimis couldn't find the default terminal." : `${preset.label} isn't installed.`;
    throw new Error(`${missing} Choose another terminal, or a custom terminal command, in Settings.`);
  }
  return { ...terminal, args: folderArgs(terminal.file, folder) ?? terminal.args, cwd: folder, label: preset.label };
}
