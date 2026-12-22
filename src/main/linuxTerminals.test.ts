import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { installedTerminals, linuxTerminalCommand } from "./linuxTerminals";
import { launch } from "./openIn";

describe("terminals on Linux", () => {
  let bin: string;
  /** Installs a command. A terminal records its folder and arguments beside itself. */
  const install = (name: string, script = 'pwd -P > "$0.out"; printf "%s\\n" "$@" >> "$0.out"') => {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const cinnamon = (exec: string) => {
    vi.stubEnv("XDG_CURRENT_DESKTOP", "X-Cinnamon");
    writeFileSync(join(bin, "gsettings.answer"), `${exec}\n`);
    // Only builtins, so it's quick on a busy machine.
    install("gsettings", `[ "$*" = "get org.cinnamon.desktop.default-applications.terminal exec" ] && read -r line < "$0.answer" && printf '%s\\n' "$line"`);
  };

  beforeEach(() => {
    bin = realpathSync(tempDir());
    vi.stubEnv("PATH", bin);
    vi.stubEnv("XDG_CURRENT_DESKTOP", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("offers only installed terminals, and never the macOS ones", async () => {
    expect(await installedTerminals()).toEqual([]);
    install("konsole");
    writeFileSync(join(bin, "ghostty"), "not executable");
    expect(await installedTerminals()).toEqual(["konsole"]);
    install("gnome-terminal");
    install("ghostty");
    install("x-terminal-emulator");
    expect(await installedTerminals()).toEqual(["terminal", "ghostty", "gnome-terminal", "konsole"]);
  });

  it("starts each terminal in the folder with its own option, without a shell", async () => {
    const folder = "/w/it's $(touch pwned); a folder";
    for (const [id, args] of [
      ["gnome-terminal", [`--working-directory=${folder}`]],
      ["konsole", ["--workdir", folder]],
      ["ghostty", ["--gtk-single-instance=false", `--working-directory=${folder}`]],
    ] as const) {
      const file = install(id);
      expect(await linuxTerminalCommand(id, folder)).toMatchObject({ file, args, cwd: folder });
    }
  });

  it("opens Cinnamon's default terminal, else x-terminal-emulator", async () => {
    const fallback = install("x-terminal-emulator");
    const konsole = install("konsole");
    const other = install("other-term");
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: fallback, args: [], cwd: "/w", label: "Terminal" });
    cinnamon("'konsole'");
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: konsole, args: ["--workdir", "/w"] });
    cinnamon(`'${other}'`);
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: other, args: [] });
    cinnamon(`'${konsole}'`);
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: konsole, args: ["--workdir", "/w"] });
    // Not installed, or no answer.
    for (const exec of ["'gone'", "''", "", "No such schema"]) {
      cinnamon(exec);
      expect((await linuxTerminalCommand("terminal", "/w")).file).toBe(fallback);
    }
    install("gsettings", "exit 1");
    expect((await linuxTerminalCommand("terminal", "/w")).file).toBe(fallback);
    rmSync(join(bin, "gsettings"));
    expect((await linuxTerminalCommand("terminal", "/w")).file).toBe(fallback);
    // Another desktop doesn't use Cinnamon's setting.
    cinnamon("'konsole'");
    vi.stubEnv("XDG_CURRENT_DESKTOP", "KDE");
    expect((await linuxTerminalCommand("terminal", "/w")).file).toBe(fallback);
  });

  it("takes the arguments Cinnamon's default is saved with, but opens a terminal it knows its own way", async () => {
    const [ghostty, wezterm] = [install("ghostty"), install("wezterm")];
    cinnamon(`'${ghostty} --gtk-single-instance=true'`);
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: ghostty, args: ["--gtk-single-instance=false", "--working-directory=/w"] });
    cinnamon("'wezterm start --cwd . %U'");
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: wezterm, args: ["start", "--cwd", "."], cwd: "/w" });
    cinnamon(`'env HINT=/a/b.desktop X= ${ghostty} --gtk-single-instance=true'`);
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: ghostty, args: ["--gtk-single-instance=false", "--working-directory=/w"], env: { HINT: "/a/b.desktop", X: "" } });
    cinnamon("'env HINT=1 gone'");
    await expect(linuxTerminalCommand("terminal", "/w")).rejects.toThrow(/default terminal/);
    cinnamon(`"wezterm --title \\"it's \\\\$(touch pwned)\\" start"`);
    expect((await linuxTerminalCommand("terminal", "/w")).args).toEqual(["--title", "it's $(touch pwned)", "start"]);
  });

  it("gives the terminal behind x-terminal-emulator its option", async () => {
    install("ghostty");
    symlinkSync(join(bin, "ghostty"), join(bin, "x-terminal-emulator"));
    expect(await linuxTerminalCommand("terminal", "/w")).toMatchObject({ file: join(bin, "x-terminal-emulator"), args: ["--gtk-single-instance=false", "--working-directory=/w"] });
  });

  it("knows a snap's terminal by its own name, though it links to snap's launcher", async () => {
    install("snap");
    symlinkSync(join(bin, "snap"), join(bin, "konsole"));
    expect(await linuxTerminalCommand("konsole", "/w")).toMatchObject({ file: join(bin, "konsole"), args: ["--workdir", "/w"] });
  });

  it("says what to do when the choice isn't there", async () => {
    await expect(linuxTerminalCommand("konsole", "/w")).rejects.toThrow(/Konsole isn't installed.*Settings/);
    await expect(linuxTerminalCommand("terminal", "/w")).rejects.toThrow(/couldn't find the default terminal.*Settings/);
    await expect(linuxTerminalCommand("iterm", "/w")).rejects.toThrow(/iTerm is only on macOS.*Settings/);
  });

  it("gives a real process the folder untouched", async () => {
    const folder = join(realpathSync(tempDir()), `it's a "folder" $HOME $(touch pwned)`);
    mkdirSync(folder);
    const file = install("konsole");
    await launch(await linuxTerminalCommand("konsole", folder), 15_000);
    expect(readFileSync(`${file}.out`, "utf8")).toBe(`${folder}\n--workdir\n${folder}\n`);
  });
});
