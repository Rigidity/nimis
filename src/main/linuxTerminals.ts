import { execFile } from "node:child_process";
import { basename, dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { type OpenAppPreset, openPresets } from "@shared/openIn";
import { findOnPath } from "./commands";
import type { OpenCommand } from "./openIn";

const run = promisify(execFile);

const installed = (command: string) => (isAbsolute(command) ? findOnPath(basename(command), dirname(command)) : findOnPath(command));

/** The desktop's default terminal: the one picked in Cinnamon's Preferred Applications, else Debian's and Ubuntu's x-terminal-emulator. */
async function defaultTerminal(): Promise<string | null> {
  let chosen: string | undefined;
  if (/cinnamon/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")) {
    const get = run("gsettings", ["get", "org.cinnamon.desktop.default-applications.terminal", "exec"], { timeout: 2000 });
    // A quoted string, like 'gnome-terminal'. One with arguments isn't a command to look up.
    chosen = /^'([^'\s]+)'$/.exec((await get.catch(() => ({ stdout: "" }))).stdout.trim())?.[1];
  }
  return (chosen && installed(chosen)) || installed("x-terminal-emulator");
}

const terminalFile = (preset: OpenAppPreset) => (preset.linux ? installed(preset.linux.command) : preset.id === "terminal" ? defaultTerminal() : null);

/** The terminals installed on this Linux machine, for Settings. */
export async function installedTerminals(): Promise<OpenAppPreset[]> {
  const files = await Promise.all(openPresets("terminal").map(async (preset) => ({ preset, file: await terminalFile(preset) })));
  return files.filter(({ file }) => file).map(({ preset }) => preset);
}

/**
 * How to open `folder` in the terminal chosen in Settings on Linux. No shell is involved: the folder is
 * where the terminal starts, and an argument too for a terminal whose option is known, since a running
 * one may be asked for the window.
 */
export async function linuxTerminalCommand(choice: string, folder: string): Promise<OpenCommand> {
  const presets = openPresets("terminal");
  const preset = presets.find((p) => p.id === choice) ?? presets[0]!;
  const file = await terminalFile(preset);
  if (!file) {
    const missing = preset.linux ? `${preset.label} isn't installed.` : preset.id === "terminal" ? "Nimis couldn't find the default terminal." : `${preset.label} is only on macOS.`;
    throw new Error(`${missing} Choose another terminal, or a custom terminal command, in Settings.`);
  }
  const known = presets.find((p) => p.linux?.command === basename(file));
  return { file, args: known?.linux?.folderArgs(folder) ?? [], cwd: folder, label: preset.label };
}
