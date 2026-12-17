import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { freshHome } from "./assistant";

vi.hoisted(() => vi.resetModules());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, mkdirSync: vi.fn(fs.mkdirSync), rmSync: vi.fn(fs.rmSync) };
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
