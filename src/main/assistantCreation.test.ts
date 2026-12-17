import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { ASSISTANT_BRIEFING, freshHome } from "./assistant";

vi.hoisted(() => vi.resetModules());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, copyFileSync: vi.fn(fs.copyFileSync), mkdirSync: vi.fn(fs.mkdirSync), rmSync: vi.fn(fs.rmSync) };
});

it("isolates Git and keeps a successful approval when temporary cleanup fails", async () => {
  const root = tempDir();
  const folder = join(root, "new", "home");
  const unrelated = join(root, "other");
  vi.stubEnv("GIT_DIR", unrelated);
  vi.stubEnv("TMPDIR", root);
  const target = freshHome(folder);
  vi.mocked(rmSync).mockImplementationOnce(() => { throw new Error("Cleanup failed"); });
  try {
    expect(await target.prepare(target.validate, () => "saved")).toBe("saved");
    expect(rmSync).toHaveBeenCalled();
    expect(existsSync(unrelated)).toBe(false);
    expect(existsSync(join(folder, ".git", "HEAD"))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("leaves a substituted staging directory untouched and rolls back only new parents", async () => {
  const root = tempDir();
  const folder = join(root, "new", "home");
  const target = freshHome(folder);
  vi.stubEnv("TMPDIR", root);
  try {
    const publish = vi.fn();
    const saving = target.prepare(target.validate, publish);
    const stage = join(root, readdirSync(root).find(name => name.startsWith("nimis-home-"))!);
    renameSync(stage, stage + "-old");
    mkdirSync(stage);
    writeFileSync(join(stage, "notes"), "Keep");
    await expect(saving).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
    expect(readFileSync(join(stage, "notes"), "utf8")).toBe("Keep");
    await expect(target.prepare(target.validate, () => { throw new Error("Write failed"); })).rejects.toThrow(/Write failed/);
    expect(existsSync(join(root, "new"))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("removes the empty staging directory if reserving the repository fails", async () => {
  const root = tempDir();
  const target = freshHome(join(root, "new"));
  vi.stubEnv("TMPDIR", root);
  try {
    vi.mocked(mkdirSync).mockImplementationOnce(() => { throw new Error("Cannot reserve"); });
    await expect(target.prepare(target.validate, vi.fn())).rejects.toThrow(/Cannot reserve/);
    expect(readdirSync(root)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["Keep my instructions", ASSISTANT_BRIEFING])("preserves competing entries inside the reserved root on partial rollback (#%#)", async text => {
  const folder = join(tempDir(), "new");
  const target = freshHome(folder);
  const publish = vi.fn();
  const real = await vi.importActual<typeof import("node:fs")>("node:fs");
  // Race the exclusive copy itself. Identical contents do not imply ownership.
  const copy = vi.mocked(copyFileSync).mockImplementation((source, destination, flags) => {
    if (destination === join(folder, "AGENTS.md")) writeFileSync(destination, text);
    real.copyFileSync(source, destination, flags);
  });
  try {
    await expect(target.prepare(target.validate, publish)).rejects.toThrow(/exist/i);
  } finally {
    copy.mockImplementation(real.copyFileSync);
  }
  expect(publish).not.toHaveBeenCalled();
  expect(readdirSync(folder)).toEqual(["AGENTS.md"]);
  expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe(text);
});

it("preserves a replacement briefing with identical contents when publication fails", async () => {
  const root = tempDir();
  const folder = join(root, "new");
  const target = freshHome(folder);
  const file = join(folder, "AGENTS.md");
  await expect(target.prepare(target.validate, () => {
    renameSync(file, join(root, "original"));
    writeFileSync(file, ASSISTANT_BRIEFING);
    throw new Error("Write failed");
  })).rejects.toThrow(/Write failed/);
  expect(readdirSync(folder)).toEqual(["AGENTS.md"]);
  expect(readFileSync(file, "utf8")).toBe(ASSISTANT_BRIEFING);
});
