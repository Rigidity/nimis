import { spawn } from "node:child_process";
import { CUSTOM_APP, openPresets } from "@shared/openIn";
import type { Settings } from "@shared/types";
import { cleanEnv } from "./relaunch";

/** A process that opens a folder in an editor or terminal. */
export interface OpenCommand {
  file: string;
  args: string[];
  /** Where it runs: the folder being opened. */
  cwd: string;
  /** The app, for error messages. */
  label: string;
}

/**
 * How to open `folder` in the editor or terminal chosen in `settings`. A preset opens with `open -a`
 * on macOS, so it works for an app started from the Dock, whose PATH lacks `code` and the like;
 * elsewhere through its command in the login shell. A custom command runs in the login shell with the
 * folder as its last argument. Throws, with what to do, when there's nothing to run.
 */
export function openCommand(target: "editor" | "terminal", settings: Settings, folder: string, platform: NodeJS.Platform = process.platform): OpenCommand {
  const choice = target === "editor" ? settings.editor : settings.terminal;
  const shell = process.env.SHELL || "/bin/sh";
  const inShell = (command: string, label: string): OpenCommand => ({
    file: shell,
    // `$1` is the folder, passed as an argument so its path is never parsed by the shell.
    args: ["-lc", `${command} "$1"`, "nimis", folder],
    cwd: folder,
    label,
  });
  if (choice === CUSTOM_APP) {
    const command = (target === "editor" ? settings.editorCommand : settings.terminalCommand).trim();
    if (!command) throw new Error(`Set the ${target} command in Settings first.`);
    return inShell(command, `the ${target} command`);
  }
  const preset = openPresets(target).find((p) => p.id === choice) ?? openPresets(target)[0]!;
  if (platform === "darwin") return { file: "open", args: ["-a", preset.macApp, folder], cwd: folder, label: preset.label };
  if (!preset.cli) throw new Error(`${preset.label} is only on macOS. Choose a custom ${target} command in Settings.`);
  return inShell(preset.cli, preset.label);
}

/** How long a command may run before it's taken to have opened the app (a custom one may not return). */
const LAUNCH_WAIT_MS = 3000;

/**
 * Runs the command, detached, and resolves once it exits successfully or is still running after a few
 * seconds. Rejects with its error output if it fails, such as `open -a` for an app that isn't installed.
 */
export function launch(command: OpenCommand, waitMs = LAUNCH_WAIT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.file, command.args, { cwd: command.cwd, env: cleanEnv(), detached: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    const timer = setTimeout(() => {
      // Still running: it's the app itself, or a launcher that waits for it. Leave it be.
      child.stderr.destroy();
      child.unref();
      resolve();
    }, waitMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Couldn't open ${command.label}: ${err.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const why = stderr.trim().split("\n").filter(Boolean).pop() ?? (signal ? `stopped by ${signal}` : `exit code ${code}`);
      reject(new Error(`Couldn't open ${command.label}: ${why}`));
    });
  });
}
