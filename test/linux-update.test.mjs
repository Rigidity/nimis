import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { appImage, desktopEntry, digest, sealFile, validate } from "../scripts/linux-app.mjs";
import { identity } from "../scripts/mac-app.mjs";
import { replace } from "../scripts/mac-update.mjs";

const launch = new URL("../scripts/linux/launch.sh", import.meta.url).pathname;
const installer = new URL("../scripts/install-linux.mjs", import.meta.url).pathname;
// Without the desktop, so what these run can't show its notifications there.
const quiet = { ...process.env, DISPLAY: "", DBUS_SESSION_BUS_ADDRESS: "" };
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

for (const [what, starts, swapped] of [
  ["swaps in a build that starts", true],
  ["puts the old version back when a build doesn't start", false],
  ["never opens a build swapped since it was approved", false, true],
]) {
  test("the shared update " + what, async t => {
    const root = temporary(t);
    const target = app(join(root, "app"), "old");
    const stage = join(root, ".stage-1");
    const seal = digest(app(join(stage, "app"), "new"));
    if (swapped) {
      // Sealed again, so only the approved checksum can tell.
      appendFileSync(join(stage, "app/icon.png"), "swapped");
      writeFileSync(join(stage, "app", sealFile), digest(join(stage, "app")));
    }
    const opened = [];
    const update = replace({
      stage, target, original: identity(target), commit: "new",
      name: "app", find: () => identity(target) ? target : undefined,
      validate: (dir, expected) => validate(dir, expected, expected ? seal : undefined),
      running: () => false, open: (fallback, dir) => opened.push([fallback, commitIn(dir)]), ready: async () => starts, stop: async () => {},
    });
    if (starts) await update;
    else await assert.rejects(update, swapped ? /doesn't match its checksum/ : /did not report ready/);
    assert.deepEqual(opened, starts ? [[false, "new"]] : swapped ? [[true, "old"]] : [[false, "new"], [true, "old"]]);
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
    const out = execFileSync(join(root, "nimis-launch"), ["--flag"], { encoding: "utf8", env: { ...quiet, NIMIS_RUN_DIR: root } });
    assert.equal(out, `started ${expected} --flag\n`);
    validate(join(root, "app"));
    assert.equal(existsSync(join(root, "launch.log")), what === "before the new version started");
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith(".stage-")), []);
  });
}

for (const during of ["previous.app", ".stage-1"]) {
  test(`a version that started stays when clearing ${during} is cut off`, { skip: linuxOnly }, t => {
    const { root } = interrupted(t, { installed: "new", previous: "old", started: true });
    // Deletes what matters most of `during`, then takes the launcher down with it.
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "rm"), `#!/bin/sh
for last; do :; done
case "$last" in */${during}) /bin/rm -f "$last/started" "$last/build.json" "$last/seal"; kill -9 $PPID ;; *) exec /bin/rm "$@" ;; esac
`, { mode: 0o755 });
    const env = { ...quiet, NIMIS_RUN_DIR: root };
    const cut = spawnSync(join(root, "nimis-launch"), { encoding: "utf8", env: { ...env, PATH: `${bin}:${env.PATH}` } });
    assert.equal(cut.signal, "SIGKILL");
    assert.equal(execFileSync(join(root, "nimis-launch"), { encoding: "utf8", env }), "started new \n");
    validate(join(root, "app"));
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

/** A home folder of its own to install in, and a checkout with a built package. */
function checkout(t) {
  const home = temporary(t);
  const root = join(home, ".local/opt/nimis");
  const built = app(join(home, "checkout/dist/linux/app"), "one");
  const env = { ...quiet, HOME: home, XDG_DATA_HOME: "" };
  return {
    home, root, built, installed: join(root, "app"), launcher: join(root, "nimis-launch"), entry: join(home, ".local/share/applications/nimis.desktop"),
    run: (args, options) => spawnSync(process.execPath, [installer, ...args], { cwd: join(home, "checkout"), encoding: "utf8", ...options, env: { ...env, ...options?.env } }),
  };
}

test("installing again finishes an install that was cut off, and explains one it can't", { skip: linuxOnly }, t => {
  const { root, installed, launcher, entry, run } = checkout(t);
  mkdirSync(installed, { recursive: true });
  const first = run(["install"]);
  assert.equal(first.status, 0, first.stderr);
  validate(installed, "one");
  rmSync(launcher);
  rmSync(entry);
  const second = run(["install"]);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists\. Use pnpm run relaunch/);
  assert.ok(existsSync(launcher) && existsSync(entry));
  appendFileSync(join(installed, "icon.png"), "damaged");
  const third = run(["install"]);
  assert.equal(third.status, 1);
  assert.match(third.stderr, /is damaged .*Delete that folder and install again/);
  assert.equal(readFileSync(join(installed, "icon.png"), "utf8"), "icon.pngdamaged");
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith(".stage-")), []);
});

test("an update cancelled because something still uses Nimis's files opens Nimis again", { skip: linuxOnly }, async t => {
  const { home, root, built, installed, run } = checkout(t);
  // A real program, so its process counts as the app's. Bash runs $BASH_ENV first.
  cpSync(realpathSync("/bin/bash"), appImage(built));
  writeFileSync(join(built, sealFile), digest(built));
  assert.equal(run(["install"]).status, 0);
  const holder = spawn(appImage(installed), ["-c", "echo open; read line"], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => holder.kill("SIGKILL"));
  await new Promise(ok => holder.stdout.once("data", ok));
  const opened = join(home, "opened");
  writeFileSync(join(home, "note"), `[ -z "$NIMIS_LAUNCH_ID" ] || echo "$NIMIS_LAUNCH_ID $NIMIS_LAUNCH_FELL_BACK watched=$NIMIS_LAUNCH_WATCHED" >> "${opened}"\n`);
  const log = openSync(join(home, "log"), "a");
  const prepared = run(["prepare", home, "0", "asked", "", installed, ""], { stdio: ["ignore", log, "pipe"], env: { BASH_ENV: join(home, "note") } });
  closeSync(log);
  assert.equal(prepared.status, 0, prepared.stderr);
  // It clears its folder before it says why it stopped, and what it opens writes on its own time.
  const read = file => existsSync(file) ? readFileSync(file, "utf8") : "";
  for (let i = 0; i < 150 && !(read(join(home, "log")).includes("cancelled") && read(opened).endsWith("\n")); i++) await sleep(200);
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith(".stage-")), []);
  assert.match(read(join(home, "log")), /still in use\. Update cancelled/);
  assert.equal(read(opened), "asked 1 watched=\n");
  validate(installed, "one");
});
