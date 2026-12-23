import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "./helpers";

/** Runs the setup in its own process, as a Vitest run using `parent` would, then `body`. */
function run(parent: string, body: string) {
  const script = `
    const { default: setup } = await import(${JSON.stringify(join(import.meta.dirname, "tempRoot.ts"))});
    setup();
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    mkdtempSync(tmpdir() + "/left-");
    ${body}`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TMPDIR: parent }, encoding: "utf8" });
}

function age(path: string, minutes: number): void {
  const time = Date.now() / 1000 - minutes * 60;
  utimesSync(path, time, time);
}

it("gives this run its own temporary folder", () => {
  expect(basename(tmpdir())).toMatch(/^nimis-run-\d+-\w{6}$/);
});

it("deletes the folder when the run ends, keeping its exit code", () => {
  const parent = tempDir();
  const ended = run(parent, "console.log(tmpdir()); process.exit(3);");
  expect(ended.status, ended.stderr).toBe(3);
  expect(ended.stdout).toContain(join(parent, "nimis-run-"));
  expect(readdirSync(parent)).toEqual([]);
});

it("deletes a killed run's folder once it has been untouched for an hour", () => {
  const parent = tempDir();
  expect(run(parent, `process.kill(process.pid, "SIGKILL"); await new Promise(() => setInterval(() => {}, 1000));`).signal).toBe("SIGKILL");
  const [killed] = readdirSync(parent);
  expect(killed).toMatch(/^nimis-run-/);

  expect(run(parent, "").status).toBe(0);
  expect(readdirSync(parent)).toEqual([killed]);

  age(join(parent, killed), 61);
  expect(run(parent, "").status).toBe(0);
  expect(readdirSync(parent)).toEqual([]);
});

it("keeps a live run's folder and everything it didn't make", () => {
  const parent = tempDir();
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const kept = [`nimis-run-${process.pid}-abc123`, `nimis-run-${gone}-abc123-mine`, "nimis-run-abc123", "nimis-test-abc123", "nimis-index-abc123", "tmp.abc123"];
  for (const name of kept) {
    mkdirSync(join(parent, name));
    age(join(parent, name), 600);
  }
  expect(run(parent, "").status).toBe(0);
  for (const name of kept) expect(existsSync(join(parent, name)), name).toBe(true);
});
