import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { command, findCommand, findOnPath, forgetCommand } from "./commands";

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
