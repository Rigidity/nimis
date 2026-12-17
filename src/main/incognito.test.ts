import { readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "../test/helpers";
import { incognitoSessionOptions, prepareIncognitoStorage } from "./incognito";

it("isolates concurrent sessions and removes abandoned data on restart without following links", async () => {
  const root = tempDir();
  const open = await prepareIncognitoStorage(root);
  const first = await open();
  const second = await open();
  expect(first.privacy).toBe("incognito");
  expect((await stat(first.directory)).mode & 0o777).toBe(0o700);
  await writeFile(join(root, "incognito-settings"), "keep");
  await writeFile(join(first.directory, "attachment"), "temporary");
  await writeFile(join(second.directory, "browser-state"), "temporary");
  await symlink(root, join(second.directory, "outside"));
  await first.close();
  await first.close();
  await expect(stat(first.directory)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(second.directory)).toContain("browser-state");

  await prepareIncognitoStorage(root);
  expect(await readdir(root)).toEqual(["incognito-settings"]);
});

it("requests fresh sessions without local transcript persistence from both providers", () => {
  expect(incognitoSessionOptions.claude).toEqual({ persistSession: false });
  expect(incognitoSessionOptions.codex).toEqual({ ephemeral: true });
});
