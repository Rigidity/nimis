import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { command, findCommand, findOnPath, forgetCommand, gitForReading } from "./commands";

describe("findOnPath", () => {
  let root: string;
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const tool = (folder: string, name: string, mode = 0o755) => {
    const file = join(folder, name);
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, mode);
    return file;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nimis-commands-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("finds the first executable of that name, in PATH order", () => {
    const [a, b, c] = [dir("a"), dir("b"), dir("c")];
    const second = tool(b, "tool");
    tool(c, "tool");
    expect(findOnPath("tool", [a, b, c].join(":"))).toBe(second);
  });

  it("skips files that aren't executable, folders, empty and relative entries", () => {
    const [a, b, c] = [dir("a"), dir("b"), dir("c")];
    tool(a, "tool", 0o644);
    mkdirSync(join(b, "tool"));
    const found = tool(c, "tool");
    expect(findOnPath("tool", ["", "relative", "~/x", a, b, c].join(":"))).toBe(found);
  });

  it("is null when nothing on the PATH has it", () => {
    expect(findOnPath("tool", dir("a"))).toBeNull();
    expect(findOnPath("tool", "")).toBeNull();
  });

  it("findCommand looks on the PATH first, then in the fallback folders (Homebrew's)", () => {
    const [path, brew] = [dir("path"), dir("brew")];
    const installed = tool(brew, "tool");
    expect(findCommand("tool", path, [brew])).toBe(installed);
    const onPath = tool(path, "tool");
    expect(findCommand("tool", path, [brew])).toBe(onPath);
    expect(findCommand("other", path, [brew])).toBeNull();
  });
});

describe("command", () => {
  it("resolves git to an absolute path", () => {
    expect(command("git")).toMatch(/^\/.*\/git$/);
  });

  it("falls back to the bare name for a command that isn't installed", () => {
    expect(command("nimis-no-such-tool")).toBe("nimis-no-such-tool");
  });

  it("looks again after an ENOENT, and not after other errors", () => {
    const path = process.env.PATH;
    const found = command("git");
    try {
      process.env.PATH = "";
      forgetCommand("git", Object.assign(new Error("exit 1"), { code: 1 }));
      expect(command("git")).toBe(found);
      forgetCommand("git", Object.assign(new Error("spawn"), { code: "ENOENT" }));
      expect(command("git")).toBe("git");
    } finally {
      process.env.PATH = path;
      forgetCommand("git", { code: "ENOENT" });
    }
    expect(command("git")).toBe(found);
  });
});

describe("gitForReading", () => {
  /** A launcher first on the PATH, which runs the git of the tools folder named in `tools`, as Apple's does. */
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "nimis-launcher-"));
    const script = (file: string, text: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "#!/bin/sh\n" + text);
      chmodSync(file, 0o755);
      return file;
    };
    const install = (name: string) => script(join(root, name, "usr/bin/git"), "echo " + name);
    const asked = join(root, "asked");
    const choose = (name: string) => writeFileSync(join(root, "tools"), name);
    const launcher = script(join(root, "bin/git"), `echo "$*" >> "${asked}"\nif [ -n "$GIT_EXEC_PATH" ]; then echo "$GIT_EXEC_PATH"; exit; fi\necho "${root}/$(cat "${root}/tools")/usr/libexec/git-core"\n`);
    vi.stubEnv("PATH", join(root, "bin") + ":" + process.env.PATH);
    forgetCommand("git", { code: "ENOENT" });
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      forgetCommand("git", { code: "ENOENT" });
      rmSync(root, { recursive: true, force: true });
    });
    return { root, launcher, install, choose, later: (ms: number) => void (now += ms), asks: () => readFileSync(asked, "utf8").trim().split("\n") };
  }

  it("is the git the launcher would run, asked for once", async () => {
    const t = setup();
    const xcode = t.install("xcode");
    t.choose("xcode");
    vi.stubEnv("GIT_EXEC_PATH", "/somewhere/else");
    expect(await Promise.all([gitForReading(t.launcher), gitForReading(t.launcher)])).toEqual([xcode, xcode]);
    t.later(59_000);
    expect(await gitForReading(t.launcher)).toBe(xcode);
    expect(t.asks()).toEqual(["--exec-path"]);
    // Everything else still goes through the launcher.
    expect(command("git")).toBe(t.launcher);
  });

  it("follows a switch to other tools within a minute, and at once when the old ones are gone", async () => {
    const t = setup();
    const [xcode, cli] = [t.install("xcode"), t.install("cli")];
    t.choose("xcode");
    expect(await gitForReading(t.launcher)).toBe(xcode);
    t.choose("cli");
    t.later(60_000);
    expect(await gitForReading(t.launcher)).toBe(cli);
    t.choose("xcode");
    forgetCommand("git", { code: "ENOENT" });
    expect(await gitForReading(t.launcher)).toBe(xcode);
  });

  it("stays with the launcher when its git can't be found", async () => {
    const t = setup();
    t.choose("missing");
    expect(await gitForReading(t.launcher)).toBe(t.launcher);
  });

  it("leaves any other git on the PATH alone", async () => {
    const t = setup();
    expect(await gitForReading("/usr/bin/git")).toBe(t.launcher);
    expect(await gitForReading(null)).toBe(t.launcher);
    expect(() => t.asks()).toThrow();
  });

  it.runIf(process.platform === "darwin")("finds the git Apple's launcher runs", async () => {
    setup();
    // The tests' own PATH has that git ahead of the launcher (see tempRoot.ts).
    vi.stubEnv("PATH", "/usr/bin:/bin");
    forgetCommand("git", { code: "ENOENT" });
    const git = await gitForReading();
    expect(git).not.toBe("/usr/bin/git");
    const [direct, launched] = [git, "/usr/bin/git"].map((file) => execFileSync(file, ["--exec-path"], { encoding: "utf8" }));
    expect(direct).toBe(launched);
  });
});
