import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";

const listing = vi.hoisted(() => ({ names: null as string[] | null }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, readdirSync: (path: string) => listing.names ?? real.readdirSync(path) };
});

// The setup file has already loaded it with the real node:fs.
vi.resetModules();
const { insideFolder } = await import("./insideFolder");

const onLinux = (path: string, root: string) => insideFolder(path, root, undefined, "linux");
const onMac = (path: string, root: string) => insideFolder(path, root, undefined, "darwin");

describe("insideFolder", () => {
  let dir: string;
  let caseSensitive: boolean;
  beforeEach(() => {
    dir = realpathSync(tempDir());
    writeFileSync(join(dir, "probe"), "");
    caseSensitive = !existsSync(join(dir, "PROBE"));
  });
  const make = (...names: string[]) => names.map((name) => {
    const path = join(dir, name);
    mkdirSync(path, { recursive: true });
    return path;
  });

  it("matches a folder and what's in it, not its siblings or parent, on every platform", () => {
    const [root, child, sibling] = make("work", "work/app", "work-old");
    for (const inside of [onLinux, onMac]) {
      expect(inside(root!, root!)).toBe(true);
      expect(inside(child!, root!)).toBe(true);
      expect(inside(join(root!, "not", "made"), root!)).toBe(true);
      expect(inside(sibling!, root!)).toBe(false);
      expect(inside(root!, child!)).toBe(false);
      expect(inside(join(dir, "other"), root!)).toBe(false);
    }
  });

  it("always ignores case and normalization on macOS, without looking at the filesystem", () => {
    expect(onMac("/Nowhere/FOO/bar", "/nowhere/foo")).toBe(true);
    expect(onMac("/nowhere/Cafe\u0301", "/nowhere/caf\u00e9")).toBe(true);
    expect(insideFolder("/nowhere/Cafe\u0301", "/nowhere/caf\u00e9", (p) => p.toLowerCase(), "darwin")).toBe(false);
    make("work");
    expect(onMac(join(dir, "WORK", "app"), join(dir, "work"))).toBe(true);
  });

  it("follows the filesystem on Linux when only one spelling was made", () => {
    make("work/app");
    // On a case-insensitive filesystem both spellings reach the folder; elsewhere the second isn't there.
    expect(onLinux(join(dir, "WORK"), join(dir, "work"))).toBe(!caseSensitive);
    expect(onLinux(join(dir, "work"), join(dir, "WORK"))).toBe(!caseSensitive);
    expect(onLinux(join(dir, "WORK", "new"), join(dir, "work"))).toBe(!caseSensitive);
    expect(onLinux(join(dir, "WORK", "APP"), join(dir, "work", "app"))).toBe(!caseSensitive);
    // Also when only a deeper folder's name differs.
    expect(onLinux(join(dir, "work", "APP", "x"), join(dir, "work", "app"))).toBe(!caseSensitive);
  });

  it("tells two folders apart on Linux when both spellings exist", ({ skip }) => {
    if (!caseSensitive) skip();
    const [lower, upper] = make("work", "WORK");
    expect(onLinux(upper!, lower!)).toBe(false);
    expect(onLinux(join(upper!, "app"), lower!)).toBe(false);
    expect(onLinux(join(lower!, "app"), lower!)).toBe(true);
  });

  it("keeps the paths together on Linux when one is a symlink that differs only in case", ({ skip }) => {
    if (!caseSensitive) skip();
    const [root] = make("work");
    symlinkSync(root!, join(dir, "WORK"));
    symlinkSync(join(dir, "gone"), join(dir, "GONE"));
    expect(onLinux(join(dir, "WORK"), root!)).toBe(true);
    expect(onLinux(join(dir, "WORK", "app"), root!)).toBe(true);
    expect(onLinux(root!, join(dir, "WORK"))).toBe(true);
    // A dangling one, and one further up whose target lacks the rest.
    expect(onLinux(join(dir, "GONE"), join(dir, "gone"))).toBe(true);
    expect(onLinux(join(dir, "WORK", "sub", "p"), join(dir, "work", "sub", "p"))).toBe(true);
  });

  it("keeps the paths together on Linux when neither exists", () => {
    expect(onLinux(join(dir, "GONE", "app"), join(dir, "gone"))).toBe(true);
    expect(onLinux(join(dir, "gone"), join(dir, "GONE"))).toBe(true);
    expect(onLinux(join(dir, "gone", "Cafe\u0301"), join(dir, "gone", "caf\u00e9"))).toBe(true);
    expect(onLinux(join(dir, "gone", "J\u030c"), join(dir, "gone", "j\u030c"))).toBe(true);
  });

  it("keeps the paths together on Linux when both listed names are one folder", ({ skip }) => {
    // Like a mount that ignores case over a server holding both names.
    if (caseSensitive) skip();
    make("work");
    listing.names = ["work", "WORK"];
    try {
      expect(onLinux(join(dir, "WORK"), join(dir, "work"))).toBe(true);
    } finally {
      listing.names = null;
    }
  });

  it("keeps the paths together on Linux when both spellings exist but only one is listed", ({ skip }) => {
    // Like a mount that ignores case and gives each spelling its own inode number.
    if (!caseSensitive) skip();
    make("work", "WORK");
    try {
      for (const name of ["work", "WORK"]) {
        listing.names = [name];
        expect(onLinux(join(dir, "WORK"), join(dir, "work"))).toBe(true);
      }
    } finally {
      listing.names = null;
    }
  });

  it("keeps the paths together on Linux when the folder can't be searched or listed", ({ skip }) => {
    if (process.getuid?.() === 0) skip();
    const [locked] = make("locked");
    make("locked/work", ...(caseSensitive ? ["locked/WORK"] : []));
    try {
      // Unsearchable, then searchable but unlistable.
      for (const mode of [0o000, 0o311]) {
        chmodSync(locked!, mode);
        expect(onLinux(join(locked!, "WORK"), join(locked!, "work"))).toBe(true);
      }
    } finally {
      chmodSync(locked!, 0o755);
    }
  });
});
