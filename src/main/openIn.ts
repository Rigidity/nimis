import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUSTOM_APP, openPresets } from "@shared/openIn";
import type { Settings } from "@shared/types";
import { linuxTerminalCommand } from "./linuxTerminals";
import { cleanEnv } from "./relaunch";

/** A process that opens a folder in an editor or terminal. */
export interface OpenCommand {
  file: string;
  args: string[];
  /** Where it runs: the folder being opened. */
  cwd: string;
  /** Added to its environment. */
  env?: Record<string, string>;
  /** The app, for error messages. */
  label: string;
}

/**
 * How to open `folder` in the editor or terminal chosen in `settings`. A preset opens with `open -a`
 * on macOS, so it works for an app started from the Dock, whose PATH lacks `code` and the like;
 * elsewhere through its command in the login shell. A custom command runs in the login shell with the
 * folder as its last argument. A terminal preset on Linux starts without a shell (see
 * linuxTerminalCommand). Throws, with what to do, when there's nothing to run.
 *
 * The folder reaches the shell as `$NIMIS_FOLDER`, so its path is never parsed as shell code, and the
 * script reads the same in sh, bash, zsh and fish (which has no `$1`).
 */
export async function openCommand(target: "editor" | "terminal", settings: Settings, folder: string, platform: NodeJS.Platform = process.platform): Promise<OpenCommand> {
  const choice = target === "editor" ? settings.editor : settings.terminal;
  const shell = process.env.SHELL || "/bin/sh";
  const inShell = (command: string, label: string): OpenCommand => ({
    file: shell,
    args: ["-lc", `${command} "$NIMIS_FOLDER"`],
    cwd: folder,
    env: { NIMIS_FOLDER: folder },
    label,
  });
  if (choice === CUSTOM_APP) {
    const command = (target === "editor" ? settings.editorCommand : settings.terminalCommand).trim();
    if (!command) throw new Error(`Set the ${target} command in Settings first.`);
    return inShell(command, `the ${target} command`);
  }
  if (target === "terminal" && platform === "linux") return linuxTerminalCommand(choice, folder);
  const presets = openPresets(target, platform);
  const preset = presets.find((p) => p.id === choice) ?? presets[0]!;
  if (platform === "darwin" && preset.macApp) return { file: "open", args: ["-a", preset.macApp, folder], cwd: folder, label: preset.label };
  if (!preset.cli) throw new Error(`${preset.label} is only on macOS. Choose a custom ${target} command in Settings.`);
  return inShell(preset.cli, preset.label);
}

/** How long a command may run before it's taken to have opened the app (a custom one may not return). */
const LAUNCH_WAIT_MS = 3000;

/**
 * Runs the command, detached, and resolves once it exits successfully or is still running after a few
 * seconds. Rejects with its error output if it fails, such as `open -a` for an app that isn't installed.
 *
 * Its error output goes to a file rather than a pipe: an app still running after the wait would be
 * killed by SIGPIPE on its next warning once nimis stopped reading the pipe (or quit).
 */
export function launch(command: OpenCommand, waitMs = LAUNCH_WAIT_MS): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nimis-open-"));
  const errFile = join(dir, "stderr");
  const fd = openSync(errFile, "w");
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command.file, command.args, {
      cwd: command.cwd,
      env: { ...cleanEnv(), ...command.env },
      detached: true,
      stdio: ["ignore", "ignore", fd],
    });
    /** Settled: by the wait running out, an error or the exit. The file is removed once it is, so a later exit mustn't read it. */
    let done = false;
    const settle = (finish: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(
      () =>
        settle(() => {
          // Still running: it's the app itself, or a launcher that waits for it. Leave it be; it keeps
          // writing to the file it has open, which is gone from the folder.
          child.unref();
          resolve();
        }),
      waitMs,
    );
    child.on("error", (err) => settle(() => reject(new Error(`Couldn't open ${command.label}: ${err.message}`))));
    child.on("exit", (code, signal) =>
      settle(() => {
        if (code === 0) return resolve();
        const why = readFileSync(errFile, "utf8").trim().split("\n").filter(Boolean).pop() ?? (signal ? `stopped by ${signal}` : `exit code ${code}`);
        reject(new Error(`Couldn't open ${command.label}: ${why}`));
      }),
    );
  }).finally(() => {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  });
}
