import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appImage, desktopEntry, digest, sealFile, validate } from "../scripts/linux-app.mjs";
import { identity } from "../scripts/mac-app.mjs";
import { replace } from "../scripts/mac-update.mjs";

const launch = new URL("../scripts/linux/launch.sh", import.meta.url).pathname;
const linuxOnly = process.platform === "linux" ? false : "needs GNU coreutils, flock and /proc";

function temporary(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "linux-update-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** A package with nothing in it that runs as Nimis. */
function app(dir, commit) {
  mkdirSync(dir, { recursive: true });
  for (const file of ["icon.png", "launch.sh", "nimis-electron.apparmor"]) writeFileSync(join(dir, file), file);
  writeFileSync(join(dir, "build.json"), JSON.stringify({ commit }));
  writeFileSync(appImage(dir), `#!/bin/sh\n[ -n "$ELECTRON_RUN_AS_NODE" ] && echo "nimis (unconfined)" && exit\necho "started ${commit} $*"\n`, { mode: 0o755 });
  writeFileSync(join(dir, sealFile), digest(dir));
  return dir;
}
const commitIn = dir => JSON.parse(readFileSync(join(dir, "build.json"))).commit;

test("a package's checksum survives a copy and changes with any name, byte or permission", t => {
  const dir = temporary(t);
  const one = app(join(dir, "one"), "abc");
  const seal = digest(one);
  assert.match(seal, /^sha256:[a-f0-9]{64}$/);
  for (const change of [
    d => writeFileSync(appImage(d), "changed"),
    d => writeFileSync(join(d, "extra"), ""),
    d => mkdirSync(join(d, "empty")),
    d => rmSync(join(d, "icon.png")),
    d => renameSync(join(d, "launch.sh"), join(d, "other.sh")),
    d => chmodSync(appImage(d), 0o700),
    d => symlinkSync("icon.png", join(d, "link")),
  ]) {
    const copy = join(dir, "copy");
    cpSync(one, copy, { recursive: true });
    assert.equal(digest(copy), seal);
    validate(copy, "abc", seal);
    change(copy);
    assert.throws(() => validate(copy, "abc", seal));
    assert.throws(() => validate(copy));
    rmSync(copy, { recursive: true });
  }
});

test("an update needs the approved checksum, not just a package that matches its own", t => {
  const dir = temporary(t);
  const approved = digest(app(join(dir, "approved"), "abc"));
  const other = app(join(dir, "other"), "abc");
  writeFileSync(appImage(other), "swapped", { mode: 0o755 });
  writeFileSync(join(other, sealFile), digest(other));
  validate(other);
  assert.throws(() => validate(other, "abc", approved), /doesn't match its checksum/);
  assert.throws(() => validate(join(dir, "approved"), "def", approved), /changed since approval/);
});

test("the menu entry quotes its path", () => {
  const entry = desktopEntry('/home/a b/$x%"\\/nimis-launch', "/home/a b/icon.png");
  assert.ok(entry.includes('\nExec="/home/a b/\\\\$x%%\\\\"\\\\\\\\/nimis-launch"\n'), entry);
  assert.ok(entry.includes("\nIcon=/home/a b/icon.png\n"));
  assert.throws(() => desktopEntry("/a\nExec=evil", "/icon"), /Unsupported/);
});

for (const [what, starts] of [["swaps in a build that starts", true], ["puts the old version back when a build doesn't start", false]]) {
  test("the shared update " + what, async t => {
    const root = temporary(t);
    const target = app(join(root, "app"), "old");
    const stage = join(root, ".stage-1");
    const seal = digest(app(join(stage, "app"), "new"));
    const opened = [];
    const update = replace({
      stage, target, original: identity(target), commit: "new",
      name: "app", find: () => identity(target) ? target : undefined, publishedName: () => "app",
      validate: (dir, expected) => validate(dir, expected, expected ? seal : undefined),
      running: () => false, open: (fallback, dir) => opened.push([fallback, commitIn(dir)]), ready: async () => starts, stop: async () => {},
    });
    if (starts) await update;
    else await assert.rejects(update, /did not report ready/);
    assert.deepEqual(opened, starts ? [[false, "new"]] : [[false, "new"], [true, "old"]]);
    assert.equal(commitIn(target), starts ? "new" : "old");
  });
}

/** An install as an update that was killed left it. */
function interrupted(t, { installed, previous, started }) {
  const root = temporary(t);
  const stage = join(root, ".stage-1");
  mkdirSync(stage);
  if (installed === "empty") mkdirSync(join(root, "app"));
  else if (installed) app(join(root, "app"), installed);
  if (previous === "empty") mkdirSync(join(stage, "previous.app"));
  else if (previous) app(join(stage, "previous.app"), previous);
  if (started) writeFileSync(join(stage, "started"), "");
  cpSync(launch, join(root, "nimis-launch"));
  return { root, stage };
}
for (const [what, state, expected] of [
  ["while staging", { installed: "old" }, "old"],
  ["before the old version moved", { installed: "old", previous: "empty" }, "old"],
  ["with the old version moved out", { previous: "old" }, "old"],
  ["with the new version's place reserved", { installed: "empty", previous: "old" }, "old"],
  ["before the new version started", { installed: "new", previous: "old" }, "old"],
  ["once the new version started", { installed: "new", previous: "old", started: true }, "new"],
  ["while putting back the old version of one that started too late", { previous: "old", started: true }, "old"],
]) {
  test("opening Nimis after an update cut off " + what + " starts a working version", { skip: linuxOnly }, t => {
    const { root } = interrupted(t, state);
    // The fake app isn't Electron, so the sandbox check has nothing to object to.
    const out = execFileSync(join(root, "nimis-launch"), ["--flag"], { encoding: "utf8", env: { ...process.env, NIMIS_RUN_DIR: root } });
    assert.equal(out, `started ${expected} --flag\n`);
    validate(join(root, "app"));
    assert.equal(existsSync(join(root, "launch.log")), what === "before the new version started");
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith(".stage-")), []);
  });
}

test("recovery leaves a version that's running in place", { skip: linuxOnly }, async t => {
  const { root, stage } = interrupted(t, { installed: "new", previous: "old" });
  cpSync("/bin/sleep", appImage(join(root, "app")));
  const running = spawn(appImage(join(root, "app")), ["60"]);
  t.after(() => running.kill("SIGKILL"));
  await new Promise((ok, fail) => running.once("spawn", ok).once("error", fail));
  execFileSync("sh", [launch, "--recover", root]);
  assert.equal(commitIn(join(root, "app")), "new");
  assert.ok(existsSync(appImage(join(stage, "previous.app"))));
  running.kill("SIGKILL");
  await new Promise(ok => running.once("exit", ok));
  execFileSync("sh", [launch, "--recover", root], { stdio: "pipe", env: { ...process.env, NIMIS_RUN_DIR: root } });
  assert.equal(commitIn(join(root, "app")), "old");
});

test("opening Nimis waits for an update in progress, and says so when there's nothing to open", { skip: linuxOnly }, async t => {
  const { root } = interrupted(t, {});
  const missing = spawnSync(join(root, "nimis-launch"), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Install it again/);
  const updater = spawn("flock", [join(root, "update.lock"), "sh", "-c", "echo locked; sleep 1; mv \"$0/ready\" \"$0/app\"", root]);
  app(join(root, "ready"), "new");
  await new Promise(ok => updater.stdout.once("data", ok));
  assert.equal(execFileSync(join(root, "nimis-launch"), { encoding: "utf8" }), "started new \n");
});
