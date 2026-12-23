import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDirs, tempDir } from "./helpers";

/** A folder that can't be deleted until `free()`, as its subfolder is read-only. */
function stuckDir() {
  const dir = tempDir();
  const inner = join(dir, "inner");
  mkdirSync(inner);
  writeFileSync(join(inner, "file"), "");
  chmodSync(inner, 0o500);
  return { dir, free: () => chmodSync(inner, 0o700) };
}

beforeEach(() => {
  // removeTempDirs also deletes the folder setup.ts runs this file from.
  process.chdir(tmpdir());
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("tries a busy folder again, quietly", async () => {
  const stuck = stuckDir();
  // The first try happens before this returns.
  const removing = removeTempDirs();
  expect(existsSync(stuck.dir)).toBe(true);
  stuck.free();
  await removing;
  expect(existsSync(stuck.dir)).toBe(false);
  expect(console.warn).not.toHaveBeenCalled();
});

it("leaves a folder it can't delete with a warning, and still deletes the rest", async () => {
  const stuck = stuckDir();
  const other = tempDir();
  try {
    await removeTempDirs();
    expect(existsSync(stuck.dir)).toBe(true);
    expect(existsSync(other)).toBe(false);
    expect(console.warn).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(stuck.dir));
  } finally {
    stuck.free();
  }
});
