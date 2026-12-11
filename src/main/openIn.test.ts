import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openLabel } from "@shared/openIn";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { createHandlers, type HostServices } from "./api";
import { DEFAULT_SETTINGS } from "./backend";
import { launch, openCommand, type OpenCommand } from "./openIn";

const settings = (patch: Partial<typeof DEFAULT_SETTINGS>) => ({ ...DEFAULT_SETTINGS, ...patch });
const shell = process.env.SHELL || "/bin/sh";

describe("openCommand", () => {
  it("opens a preset with open -a on macOS", () => {
    expect(openCommand("editor", settings({ editor: "cursor" }), "/w/a b", "darwin")).toEqual({
      file: "open",
      args: ["-a", "Cursor", "/w/a b"],
      cwd: "/w/a b",
      label: "Cursor",
    });
    expect(openCommand("terminal", settings({ terminal: "ghostty" }), "/w", "darwin").args).toEqual(["-a", "Ghostty", "/w"]);
  });

  it("runs an editor's command in the login shell elsewhere, with the folder as an argument rather than in the script", () => {
    const command = openCommand("editor", settings({ editor: "vscode" }), "/w/$(rm -rf x)", "linux");
    expect(command).toEqual({ file: shell, args: ["-lc", 'code "$1"', "nimis", "/w/$(rm -rf x)"], cwd: "/w/$(rm -rf x)", label: "VS Code" });
  });

  it("says to choose a custom command for a macOS-only terminal elsewhere", () => {
    expect(() => openCommand("terminal", settings({ terminal: "iterm" }), "/w", "linux")).toThrow(/only on macOS.*custom terminal command/);
  });

  it("runs a custom command in the login shell on any platform, and asks for one when it's empty", () => {
    expect(openCommand("terminal", settings({ terminal: "custom", terminalCommand: " wezterm start --cwd " }), "/w", "darwin").args).toEqual([
      "-lc",
      'wezterm start --cwd "$1"',
      "nimis",
      "/w",
    ]);
    expect(() => openCommand("editor", settings({ editor: "custom", editorCommand: "  " }), "/w", "darwin")).toThrow(/Set the editor command/);
  });

  it("falls back to the first preset for a choice it doesn't know", () => {
    expect(openCommand("editor", settings({ editor: "emacs" }), "/w", "darwin").label).toBe("VS Code");
  });
});

describe("openLabel", () => {
  it("names the chosen app, or the kind of app for a custom command", () => {
    expect(openLabel("editor", "zed")).toBe("Open in Zed");
    expect(openLabel("terminal", "custom")).toBe("Open in your terminal");
    expect(openLabel("finder", undefined)).toBe("Show in Finder");
  });
});

describe("launch", () => {
  const inShell = (script: string, folder: string): OpenCommand => ({ file: "/bin/sh", args: ["-c", script, "nimis", folder], cwd: folder, label: "Test" });

  it("runs in the folder and passes its path through untouched", async () => {
    const folder = join(tempDir(), `it's a "folder" $HOME`);
    mkdirSync(folder);
    const out = join(folder, "..", "out.txt");
    await launch(inShell(`printf '%s\\n%s' "$1" "$(pwd -P)" > '${out}'`, folder));
    const [arg, cwd] = readFileSync(out, "utf8").split("\n");
    expect(arg).toBe(folder);
    expect(cwd?.endsWith(`it's a "folder" $HOME`)).toBe(true);
  });

  it("rejects with the last line of what a failing command printed", async () => {
    await expect(launch(inShell("echo first >&2; echo \"Unable to find application named 'Zed'\" >&2; exit 1", tempDir()))).rejects.toThrow(
      "Couldn't open Test: Unable to find application named 'Zed'",
    );
    await expect(launch(inShell("exit 3", tempDir()))).rejects.toThrow("Couldn't open Test: exit code 3");
  });

  it("rejects when the program can't be started", async () => {
    await expect(launch({ file: join(tempDir(), "missing"), args: [], cwd: tempDir(), label: "Test" })).rejects.toThrow(/Couldn't open Test: .*ENOENT/);
  });

  it("takes a command still running after the wait to have opened the app", async () => {
    await expect(launch(inShell("sleep 1", tempDir()), 50)).resolves.toBeUndefined();
  });
});

describe("openThreadIn", () => {
  async function setup() {
    const t = await makeProject();
    const host: HostServices = { pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}) };
    const handlers = createHandlers(t.backend, host);
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to end");
    return { ...t, host, handlers, thread };
  }

  it("opens the thread's folder in the editor and terminal from Settings, or Finder", async () => {
    const t = await setup();
    await t.backend.updateSettings({ editor: "custom", editorCommand: "subl", terminal: "custom", terminalCommand: "wezterm start --cwd" });
    await t.handlers.openThreadIn(t.thread.id, "editor");
    await t.handlers.openThreadIn(t.thread.id, "terminal");
    await t.handlers.openThreadIn(t.thread.id, "finder");
    const cwd = t.thread.cwd;
    expect(vi.mocked(t.host.launch).mock.calls.map(([c]) => [c.cwd, c.args[1]])).toEqual([
      [cwd, 'subl "$1"'],
      [cwd, 'wezterm start --cwd "$1"'],
    ]);
    expect(t.host.openPath).toHaveBeenCalledWith(cwd);
  });

  it("says so when the folder is gone, without starting anything", async () => {
    const t = await setup();
    renameSync(t.repo, `${t.repo}-moved`);
    await expect(t.handlers.openThreadIn(t.thread.id, "editor")).rejects.toThrow(/doesn't exist/);
    await expect(t.handlers.openThreadIn(t.thread.id, "finder")).rejects.toThrow(/doesn't exist/);
    await expect(t.handlers.openThreadIn("nope", "editor")).rejects.toThrow(/no longer exists/);
    expect(t.host.launch).not.toHaveBeenCalled();
    expect(t.host.openPath).not.toHaveBeenCalled();
  });
});

describe("editor and terminal settings", () => {
  it("default to VS Code and Terminal", async () => {
    const t = await makeProject();
    expect(t.backend.getSettings()).toMatchObject({ editor: "vscode", editorCommand: "", terminal: "terminal", terminalCommand: "" });
  });

  it("refuse an app nimis doesn't offer, and a custom choice with no command", async () => {
    const t = await makeProject();
    await expect(t.backend.updateSettings({ editor: "emacs" })).rejects.toThrow(/isn't one of the editors/);
    await expect(t.backend.updateSettings({ terminal: "custom" })).rejects.toThrow(/Enter the terminal command/);
    await expect(t.backend.updateSettings({ terminal: "custom", terminalCommand: "  " })).rejects.toThrow(/Enter the terminal command/);
    const saved = await t.backend.updateSettings({ terminal: "custom", terminalCommand: "wezterm start --cwd" });
    expect(saved).toMatchObject({ terminal: "custom", terminalCommand: "wezterm start --cwd" });
    // Clearing the command of the custom choice in use is refused too.
    await expect(t.backend.updateSettings({ terminalCommand: "" })).rejects.toThrow(/Enter the terminal command/);
  });
});
