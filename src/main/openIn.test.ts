import { PREVIEW_BYTES } from "@shared/textPreview";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openAppOptions, openedNote, openLabel } from "@shared/openIn";
import { base64Bytes, MAX_REMOTE_DOWNLOAD_BYTES } from "@shared/types";
import { makeBackend, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { createHandlers, type HostServices } from "./api";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { DEFAULT_SETTINGS } from "./backend";
import { launch, openCommand, type OpenCommand } from "./openIn";

const settings = (patch: Partial<typeof DEFAULT_SETTINGS>) => ({ ...DEFAULT_SETTINGS, ...patch });
const shell = process.env.SHELL || "/bin/sh";

describe("openCommand", () => {
  it("opens a preset with open -a on macOS", async () => {
    expect(await openCommand("editor", settings({ editor: "cursor" }), "/w/a b", "darwin")).toEqual({
      file: "open",
      args: ["-a", "Cursor", "/w/a b"],
      cwd: "/w/a b",
      label: "Cursor",
    });
    expect((await openCommand("terminal", settings({ terminal: "ghostty" }), "/w", "darwin")).args).toEqual(["-a", "Ghostty", "/w"]);
  });

  it("runs an editor's command in the login shell elsewhere, with the folder in the environment rather than in the script", async () => {
    const command = await openCommand("editor", settings({ editor: "vscode" }), "/w/$(rm -rf x)", "linux");
    expect(command).toEqual({
      file: shell,
      args: ["-lc", 'code "$NIMIS_FOLDER"'],
      cwd: "/w/$(rm -rf x)",
      env: { NIMIS_FOLDER: "/w/$(rm -rf x)" },
      label: "VS Code",
    });
  });

  it("says to choose a custom command for a macOS-only terminal elsewhere", async () => {
    await expect(openCommand("terminal", settings({ terminal: "iterm" }), "/w", "linux")).rejects.toThrow(/iTerm is only on macOS\. Choose a custom terminal command/);
  });

  it("runs a custom command in the login shell on any platform, and asks for one when it's empty", async () => {
    expect((await openCommand("terminal", settings({ terminal: "custom", terminalCommand: " wezterm start --cwd " }), "/w", "darwin")).args).toEqual([
      "-lc",
      'wezterm start --cwd "$NIMIS_FOLDER"',
    ]);
    await expect(openCommand("editor", settings({ editor: "custom", editorCommand: "  " }), "/w", "darwin")).rejects.toThrow(/Set the editor command/);
  });

  it("falls back to the first preset for a choice it doesn't know", async () => {
    expect((await openCommand("editor", settings({ editor: "emacs" }), "/w", "darwin")).label).toBe("VS Code");
    expect((await openCommand("terminal", settings({ terminal: "konsole" }), "/w", "darwin")).args).toEqual(["-a", "Terminal", "/w"]);
  });
});

describe("openAppOptions", () => {
  const labels = (...args: Parameters<typeof openAppOptions>) => openAppOptions(...args).map((o) => o.label);

  it("lists macOS's terminals until the host's load, then only the installed ones", () => {
    expect(openAppOptions("terminal", "terminal", null)).toEqual([
      { value: "terminal", label: "Terminal" },
      { value: "iterm", label: "iTerm" },
      { value: "ghostty", label: "Ghostty" },
      { value: "custom", label: "Custom command" },
    ]);
    expect(labels("terminal", "ghostty", ["terminal", "iterm", "ghostty"])).toEqual(["Terminal", "iTerm", "Ghostty", "Custom command"]);
    expect(labels("terminal", "terminal", ["terminal", "gnome-terminal"])).toEqual(["Terminal", "GNOME Terminal", "Custom command"]);
  });

  it("keeps the current choice, and says when it isn't installed", () => {
    expect(labels("terminal", "konsole", null)).toContain("Konsole");
    expect(labels("terminal", "konsole", ["terminal"])).toEqual(["Terminal", "Konsole (not installed)", "Custom command"]);
    expect(labels("terminal", "custom", [])).toEqual(["Custom command"]);
  });

  it("offers every editor, as before", () => {
    expect(labels("editor", "zed", null)).toEqual(["VS Code", "Cursor", "Zed", "Custom command"]);
  });
});

describe("openLabel", () => {
  it("names the chosen app, or the kind of app for a custom command", () => {
    expect(openLabel("editor", { editor: "zed", terminal: "custom" }, "darwin")).toBe("Open in Zed");
    expect(openLabel("terminal", { editor: "zed", terminal: "custom" }, "darwin")).toBe("Open in your terminal");
    expect(openLabel("terminal", { editor: "zed", terminal: "gnome-terminal" }, "linux")).toBe("Open in GNOME Terminal");
    expect(openLabel("editor", null, null)).toBe("Open in your editor");
    expect(openLabel("finder", null, "darwin")).toBe("Show in Finder");
    for (const platform of ["linux", null]) expect(openLabel("finder", null, platform)).toBe("Show in your file manager");
  });

  it("says where the folder opened, for a device away from the Mac", () => {
    expect(openedNote("editor", { editor: "zed", terminal: "custom" }, "darwin")).toBe("Opened in Zed on the computer running Nimis.");
    expect(openedNote("terminal", null, null)).toBe("Opened in your terminal on the computer running Nimis.");
    expect(openedNote("finder", null, "darwin")).toBe("Shown in Finder on the computer running Nimis.");
    expect(openedNote("finder", null, "linux")).toBe("Shown in your file manager on the computer running Nimis.");
  });
});

describe("launch", () => {
  const inShell = (script: string, folder: string): OpenCommand => ({ file: "/bin/sh", args: ["-c", script, "nimis", folder], cwd: folder, label: "Test" });

  it("runs a custom command in the folder, given the folder's path as its last argument, untouched by the shell", async () => {
    const name = `it's a "folder" $HOME $(touch pwned)`;
    const folder = join(tempDir(), name);
    mkdirSync(folder);
    const out = join(folder, "..", "out.txt");
    // The login shell, as for real; the folder is added after the redirect, as printf's second argument.
    const command = await openCommand("editor", settings({ editor: "custom", editorCommand: `printf '%s\\n%s' "$(pwd -P)" > '${out}'` }), folder);
    await launch(command);
    const [cwd, arg] = readFileSync(out, "utf8").split("\n");
    expect(cwd?.endsWith(name)).toBe(true);
    expect(arg).toBe(folder);
    expect(existsSync(join(folder, "pwned"))).toBe(false);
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

  it("takes a command still running after the wait to have opened the app, even if it fails later", async () => {
    await expect(launch(inShell("sleep 1; echo late >&2; exit 1", tempDir()), 50)).resolves.toBeUndefined();
  });

  it("leaves an app running after the wait able to write its warnings", async () => {
    const dir = tempDir();
    // With a pipe nobody reads any more, the warning would kill it with SIGPIPE before it got to "alive".
    await launch(inShell(`sleep 0.3; echo warning >&2; echo alive > '${join(dir, "alive")}'`, dir), 50);
    await waitFor(() => existsSync(join(dir, "alive")), "the app to carry on after its warning", 5000);
  });
});

describe("openThreadIn", () => {
  async function setup() {
    const t = await makeProject();
    const host: HostServices = { pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}) };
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
      [cwd, 'subl "$NIMIS_FOLDER"'],
      [cwd, 'wezterm start --cwd "$NIMIS_FOLDER"'],
    ]);
    expect(t.host.openPath).toHaveBeenCalledWith(cwd);
  });

  it("says which system runs Nimis, for labels on every device", async () => {
    const { handlers } = await setup();
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      for (const value of ["linux", "darwin"]) {
        Object.defineProperty(process, "platform", { ...real, value });
        expect(await handlers.hostPlatform()).toBe(value);
      }
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  it.runIf(process.platform === "darwin")("offers and opens the same terminals as ever on macOS, and refuses Linux's", async () => {
    const t = await setup();
    expect(await t.handlers.listTerminals()).toEqual(["terminal", "iterm", "ghostty"]);
    await t.handlers.openThreadIn(t.thread.id, "terminal");
    expect(t.host.launch).toHaveBeenCalledWith({ file: "open", args: ["-a", "Terminal", t.thread.cwd], cwd: t.thread.cwd, label: "Terminal" });
    await expect(t.backend.updateSettings({ terminal: "konsole" })).rejects.toThrow(/isn't one of the terminals/);
  });

  it.runIf(process.platform === "linux")("lists and opens an installed terminal on Linux", async () => {
    const t = await setup();
    const bin = tempDir();
    writeFileSync(join(bin, "konsole"), "#!/bin/sh\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      expect(await t.handlers.listTerminals()).toContain("konsole");
      expect(await t.handlers.listTerminals()).not.toContain("iterm");
      await expect(t.backend.updateSettings({ terminal: "iterm" })).rejects.toThrow(/isn't one of the terminals/);
      await t.backend.updateSettings({ terminal: "konsole" });
      await t.handlers.openThreadIn(t.thread.id, "terminal");
      expect(t.host.launch).toHaveBeenCalledWith({ file: join(bin, "konsole"), args: ["--workdir", t.thread.cwd], cwd: t.thread.cwd, label: "Konsole" });
    } finally {
      vi.unstubAllEnvs();
    }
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

describe("from a device without the Mac's screen", () => {
  it("reads a thread's attached file back, and no other", async () => {
    const t = await makeProject();
    const handlers = createHandlers(t.backend, { pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}) });
    const data = Buffer.from("# notes").toString("base64");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "see", attachments: [{ kind: "upload", name: "notes.md", mediaType: "text/markdown", data }], workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to end");
    const first = t.backend.getEvents(thread.id)[0].event;
    const file = first.kind === "user" ? first.attachments?.[0] : undefined;
    expect(file?.kind).toBe("file");
    if (file?.kind !== "file") throw new Error("Missing attachment");
    const other = join(t.repo, "README.md");
    expect(handlers.readAttachment(thread.id, file.path)).toBe(data);
    expect(() => handlers.readAttachment(thread.id, other)).toThrow(/isn't attached/);
    // Up to the limit it's sent; one byte more is refused rather than read into memory.
    truncateSync(file.path, MAX_REMOTE_DOWNLOAD_BYTES);
    expect(base64Bytes(handlers.readAttachment(thread.id, file.path) as string)).toBe(MAX_REMOTE_DOWNLOAD_BYTES);
    truncateSync(file.path, MAX_REMOTE_DOWNLOAD_BYTES + 1);
    expect(() => handlers.readAttachment(thread.id, file.path)).toThrow(/notes\.md is too big to open from here: files over 32 MB open only on the computer running Nimis\./);
    writeFileSync(file.path, "# notes");
    await expect(handlers.previewAttachment(thread.id, file.path)).resolves.toEqual({ text: "# notes", truncated: false });
    await expect(handlers.previewAttachment(thread.id, other)).rejects.toThrow(/isn't attached/);
    await expect(handlers.previewAttachment("another", file.path)).rejects.toThrow(/isn't attached/);

    const long = "x".repeat(PREVIEW_BYTES + 20);
    writeFileSync(file.path, long);
    await expect(handlers.previewAttachment(thread.id, file.path)).resolves.toEqual({ text: long.slice(0, PREVIEW_BYTES), truncated: true });
    expect(handlers.readAttachment(thread.id, file.path)).toBe(Buffer.from(long).toString("base64"));
    renameSync(file.path, file.path + ".pdf");
    await expect(handlers.previewAttachment(thread.id, file.path + ".pdf")).rejects.toThrow(/No text preview/);
    // Data and source files preview as text too; anything else doesn't.
    renameSync(file.path + ".pdf", file.path + ".csv");
    await expect(handlers.previewAttachment(thread.id, file.path + ".csv")).resolves.toMatchObject({ truncated: true });
    renameSync(file.path + ".csv", file.path + ".zip");
    await expect(handlers.previewAttachment(thread.id, file.path + ".zip")).rejects.toThrow(/No text preview/);
    symlinkSync(other, file.path);
    await expect(handlers.previewAttachment(thread.id, file.path)).rejects.toThrow(/isn't attached/);
  });

  it("previews linked text files in projects and threads' worktrees, and nothing outside them or hidden", async () => {
    const t = await makeProject();
    const handlers = createHandlers(t.backend, { pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}) });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "see", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to end");
    const cwd = t.backend.listThreads().find((x) => x.id === thread.id)!.cwd;
    expect(cwd).not.toBe(t.repo);
    // Links name real paths; the temporary folder sits behind a symlink on macOS.
    const link = (path: string) => pathToFileURL(realpathSync(path)).href;
    writeFileSync(join(cwd, "notes.md"), "# worktree notes");
    writeFileSync(join(t.repo, "plan.md"), "# plan");
    writeFileSync(join(cwd, ".env"), "KEY=1");
    mkdirSync(join(cwd, ".github"));
    writeFileSync(join(cwd, ".github", "notes.md"), "hidden");
    const elsewhere = join(tempDir(), "elsewhere.md");
    writeFileSync(elsewhere, "outside");
    await expect(handlers.previewLocalFile(link(join(cwd, "notes.md")), null)).resolves.toEqual({ text: "# worktree notes", truncated: false });
    await expect(handlers.previewLocalFile(link(join(t.repo, "plan.md")), null)).resolves.toEqual({ text: "# plan", truncated: false });
    for (const file of [join(cwd, ".env"), join(cwd, ".github", "notes.md"), elsewhere]) {
      await expect(handlers.previewLocalFile(link(file), null), file).rejects.toThrow(/can't be previewed/);
    }
    // A thread's folder stays readable after the worktrees folder moves elsewhere.
    await t.backend.updateSettings({ worktreesDir: tempDir() });
    await expect(handlers.previewLocalFile(link(join(cwd, "notes.md")), null)).resolves.toEqual({ text: "# worktree notes", truncated: false });
  });

  it("checks gallery images like linked text files and still verifies image bytes", async () => {
    const t = await makeProject();
    const handlers = createHandlers(t.backend, { pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}) });
    const repo = realpathSync(t.repo);
    const path = (name: string) => pathToFileURL(join(repo, name)).href;
    const image = (name: string) => handlers.previewLocalImage({ linked: path(name) }, "");
    const html = '<h1>Study</h1><img src="frames/first%20view.gif">';
    writeFileSync(join(repo, "index.htm"), html);
    mkdirSync(join(repo, "frames"));
    const bytes = Buffer.from("GIF89a");
    writeFileSync(join(repo, "frames/first view.gif"), bytes);
    await expect(handlers.previewLocalFile(path("index.htm"), "")).resolves.toEqual({ text: html, truncated: false });
    await expect(image("frames/first view.gif")).resolves.toBe(`data:image/gif;base64,${bytes.toString("base64")}`);
    writeFileSync(join(repo, "fake.png"), "<svg></svg>");
    await expect(image("fake.png")).rejects.toThrow("It isn't a PNG");
    writeFileSync(join(repo, ".hidden.gif"), bytes);
    writeFileSync(join(repo, "run.gif"), bytes, { mode: 0o755 });
    symlinkSync(join(repo, "frames"), join(repo, "alias"));
    for (const file of [".hidden.gif", "run.gif", "alias/first view.gif", "gone.png"]) {
      await expect(image(file)).rejects.toThrow("missing or can't be read");
    }
  });

  it("resolves the same image name in each thread's own worktree", async () => {
    const t = await makeProject();
    await t.backend.updateSettings({ worktreesDir: join(realpathSync(t.dir), "worktrees") });
    const handlers = createHandlers(t.backend, { pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}) });
    for (const prompt of ["first", "second"]) {
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "worktree" });
      await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to end");
      const bytes = Buffer.from("GIF89a" + prompt);
      writeFileSync(join(t.thread(thread.id)!.cwd, "tile.gif"), bytes);
      await expect(handlers.previewLocalImage("tile.gif", thread.id)).resolves.toBe(`data:image/gif;base64,${bytes.toString("base64")}`);
    }
    await expect(handlers.previewLocalImage("tile.gif", "unknown")).rejects.toThrow("The file is missing");
  });

  it("adds a project at a typed path instead of opening the folder dialog", async () => {
    const t = await makeProject();
    const pickDirectory = vi.fn(async () => null);
    const handlers = createHandlers(t.backend, { pickDirectory, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}) });
    const repo = makeRepo(join(t.dir, "typed"));
    expect(await handlers.addProject(repo)).toMatchObject({ name: "typed", path: repo });
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(await handlers.addProject()).toBeNull();
    expect(pickDirectory).toHaveBeenCalledOnce();
    await expect(handlers.addProject("typed")).rejects.toThrow(/isn't a full path/);
  });
});

describe("openThreadIn on a worktree thread without its worktree", () => {
  it("refuses rather than opening the project's own checkout", async () => {
    const dir = tempDir();
    // A repository with no commits has no base to branch from, so creating the worktree fails.
    const repo = join(dir, "empty");
    sh(dir, "init", "-q", "-b", "main", repo);
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo);
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "error", "the worktree to fail");
    const host: HostServices = { pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}) };
    const handlers = createHandlers(t.backend, host);
    for (const target of ["editor", "terminal", "finder"] as const) {
      await expect(handlers.openThreadIn(thread.id, target)).rejects.toThrow(/worktree hasn't been created/);
    }
    expect(host.launch).not.toHaveBeenCalled();
    expect(host.openPath).not.toHaveBeenCalled();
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
