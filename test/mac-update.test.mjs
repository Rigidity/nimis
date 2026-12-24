import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findInstallation, identity, matchesPath } from "../scripts/mac-app.mjs";
import { clearStarted, exchange, handoffValidator, launchEnv, publish, releaseLock, replace, restorePrevious, takeLock } from "../scripts/mac-update.mjs";

const macOnly = process.platform !== "darwin" && "requires macOS";

// No macOS commands or application processes. Only the renames are real.
function fixture(t, name = "Nimis.app") {
  const dir = mkdtempSync(join(tmpdir(), "update-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const stage = join(dir, "stage");
  const target = join(dir, name);
  const next = join(stage, "Nimis.app");
  const scripts = join(next, "Contents/Resources/app/scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "mac-app.mjs"), "");
  mkdirSync(target);
  const calls = [];
  const original = identity(target);
  const candidate = identity(next);
  const run = overrides => replace({
    stage, target, roots: [dir], original, commit: "abc",
    validate: (app, sha) => {
      if (app === next) assert.equal(sha, "abc");
    },
    running: () => false,
    open: (fallback, app) => calls.push([fallback, identity(app)]),
    ready: async () => true,
    stop: async () => calls.push("stop"),
    ...overrides,
  });
  return { dir, stage, target, next, original, candidate, calls, run };
}

test("publishes the staged bundle and keeps the old one until readiness", async t => {
  const f = fixture(t);
  await f.run({ ready: async () => {
    assert.equal(identity(join(f.stage, "previous.app")), f.original);
    return true;
  } });
  assert.deepEqual(f.calls, [[false, f.candidate]]);
});

test("current-code restart leaves the installation in place", async t => {
  const f = fixture(t);
  await f.run({ commit: "" });
  assert.deepEqual(f.calls, [[false, f.original]]);
});

test("invalid staged build reopens only the validated original", async t => {
  const f = fixture(t);
  await assert.rejects(f.run({ validate: path => {
    if (path === f.next) throw Error("bad signature");
  } }), /bad signature/);
  assert.deepEqual(f.calls, [[true, f.original]]);
});

test("startup timeout stops candidate and restores previous install", async t => {
  const f = fixture(t);
  await assert.rejects(f.run({ ready: async () => false }), /did not report ready/);
  assert.deepEqual(f.calls, [[false, f.candidate], "stop", [true, f.original]]);
  assert.equal(identity(f.target), f.original);
});

test("LaunchServices failure also restores the previous installation", async t => {
  const f = fixture(t);
  await assert.rejects(f.run({ open: fallback => {
    if (!fallback) throw Error("launch failed");
    assert.equal(identity(f.target), f.original);
  } }), /launch failed/);
  assert.equal(identity(f.target), f.original);
});

test("an unexpected occupant is never moved, signalled or opened", async t => {
  const f = fixture(t);
  let occupant;
  await assert.rejects(f.run({ ready: async () => {
    renameSync(f.target, join(f.stage, "elsewhere"));
    mkdirSync(f.target);
    occupant = identity(f.target);
    return false;
  } }), /Cannot restore backup/);
  assert.deepEqual(f.calls, [[false, f.candidate]]);
  assert.equal(identity(f.target), occupant);
  assert.equal(identity(join(f.stage, "previous.app")), f.original);
});

test("never opens an invalid installation or follows a symlink", async t => {
  const f = fixture(t);
  await assert.rejects(f.run({ validate: () => { throw Error("invalid"); } }), /invalid/);
  renameSync(f.target, join(f.stage, "elsewhere"));
  symlinkSync(f.next, f.target);
  await assert.rejects(f.run(), /Expected an app directory/);
  assert.deepEqual(f.calls, []);
});

test("keeps backup if a process still uses the candidate", async t => {
  const f = fixture(t);
  let running = false;
  await assert.rejects(f.run({ running: () => running, ready: async () => {
    running = true;
    return false;
  } }), /Cannot safely roll back/);
  assert.equal(identity(join(f.stage, "previous.app")), f.original);
  assert.equal(identity(f.target), f.candidate);
});

test("handoff requires the approved signed copy even for the same commit and signer", async t => {
  for (const actual of ["approved", "swapped"]) {
    const f = fixture(t);
    const validate = handoffValidator((app, commit) => {
      if (app === f.next) assert.equal(commit, "abc");
    }, "pinned", "approved", (app, pin, legacy = false) => {
      assert.equal(pin, "pinned");
      assert.equal(legacy, app === f.target);
    }, () => actual);
    if (actual === "approved") {
      await f.run({ validate });
      assert.deepEqual(f.calls, [[false, f.candidate]]);
    } else {
      await assert.rejects(f.run({ validate }), /changed during handoff/);
      assert.deepEqual(f.calls, [[true, f.original]]);
      assert.equal(identity(f.target), f.original);
    }
  }
});

test("a matching seal cannot override failed signer verification during handoff", async t => {
  const f = fixture(t);
  const verified = [];
  const validate = handoffValidator(() => {}, "pinned", "approved", (app, pin, legacy = false) => {
    verified.push([app, pin, legacy]);
    if (app === f.next) throw Error("Wrong signer");
  }, () => "approved");
  await assert.rejects(f.run({ validate }), /Wrong signer/);
  assert.deepEqual(verified, [[f.target, "pinned", true], [f.next, "pinned", false], [f.target, "pinned", true]]);
  assert.deepEqual(f.calls, [[true, f.original]]);
});

test("old updater's lowercase install stays put on restart and migrates on rebuild in either folder", async t => {
  for (const local of [true, false]) {
    const f = fixture(t, "nimis.app");
    const other = join(f.dir, "other");
    const roots = local ? [other, f.dir] : [f.dir, other];
    const canonical = join(f.dir, "Nimis.app");
    assert.equal(findInstallation(roots), f.target);
    await f.run({ roots, commit: "", open: (_, app) => assert.equal(app, f.target) });
    assert.ok(readdirSync(f.dir).includes("nimis.app"));
    await f.run({
      roots,
      running: app => { assert.equal(app, f.target); return false; },
      open: (fallback, app) => {
        assert.equal(fallback, false);
        assert.equal(app, canonical);
        assert.equal(identity(app), f.candidate);
      },
      ready: async app => {
        assert.equal(app, canonical);
        assert.equal(identity(join(f.stage, "previous.app")), f.original);
        return true;
      },
    });
    assert.equal(findInstallation(roots), canonical);
    assert.deepEqual(readdirSync(f.dir).filter(s => s.endsWith(".app")), ["Nimis.app"]);
  }
});

test("timeout stops the capitalized bundle and reopens the restored lowercase original", async t => {
  const f = fixture(t, "nimis.app");
  const canonical = join(f.dir, "Nimis.app");
  await assert.rejects(f.run({
    open: (fallback, app) => f.calls.push([fallback, app]),
    ready: async () => false,
    stop: async app => f.calls.push(["stop", app]),
  }), /did not report ready/);
  assert.deepEqual(f.calls, [[false, canonical], ["stop", canonical], [true, f.target]]);
  assert.equal(findInstallation([f.dir]), f.target);
  assert.equal(identity(f.target), f.original);
});

test("refuses a second installation appearing in the other folder during validation", async t => {
  const f = fixture(t, "nimis.app");
  const other = join(f.dir, "other");
  await assert.rejects(f.run({ roots: [f.dir, other], validate: app => {
    if (app === f.next) mkdirSync(join(other, "Nimis.app"), { recursive: true });
  } }), /two Nimis/);
  assert.equal(identity(f.target), f.original);
  assert.equal(identity(f.next), f.candidate);
  assert.deepEqual(f.calls, []);
});

test("accepts only real filename aliases and rejects distinct installations", t => {
  const f = fixture(t, "nimis.app");
  const canonical = join(f.dir, "Nimis.app");
  const alias = identity(canonical) === f.original;
  for (const suffix of ["Contents/Resources/app", "Contents/MacOS/nimis"]) {
    assert.equal(matchesPath(join(canonical, suffix), f.target, suffix), alias);
    assert.equal(matchesPath(join(f.next, suffix), f.target, suffix), false);
  }
  if (!alias) {
    mkdirSync(canonical);
    assert.throws(() => findInstallation([f.dir]), /two Nimis/);
  }
});

test("publication never replaces an empty directory or a dangling link", t => {
  const f = fixture(t);
  assert.throws(() => publish(f.next, f.target), /EEXIST/);
  assert.equal(identity(f.target), f.original);
  renameSync(f.target, join(f.stage, "elsewhere"));
  symlinkSync(join(f.dir, "missing"), f.target);
  assert.throws(() => publish(f.next, f.target), /EEXIST/);
  assert.throws(() => findInstallation([f.dir]), /Expected an app directory/);
  assert.equal(identity(f.next), f.candidate);
});

test("distinguishes same-folder duplicates from aliases regardless of the fixture volume", t => {
  const f = fixture(t, "nimis.app");
  assert.equal(findInstallation([f.dir], () => f.original), f.target);
  assert.throws(() => findInstallation([f.dir], path => path === f.target ? f.original : f.candidate), /two Nimis/);
});

test("a replacement at the new path during readiness cannot cause backup cleanup", async t => {
  const f = fixture(t, "nimis.app");
  await assert.rejects(f.run({ ready: async app => {
    renameSync(app, join(f.stage, "elsewhere"));
    mkdirSync(app);
    return true;
  } }), /Cannot restore backup/);
  assert.deepEqual(f.calls, [[false, f.candidate]]);
  assert.equal(identity(join(f.stage, "previous.app")), f.original);
});

test("a rebuild with no previous install publishes and opens Nimis.app", async t => {
  const f = fixture(t);
  rmSync(f.target, { recursive: true });
  await f.run({ original: "" });
  assert.deepEqual(f.calls, [[false, f.candidate]]);
  assert.equal(findInstallation([f.dir]), join(f.dir, "Nimis.app"));
});

test("a missing candidate cannot trigger a second launch while its process may still be alive", async t => {
  const f = fixture(t, "nimis.app");
  await assert.rejects(f.run({ ready: async app => {
    renameSync(app, join(f.stage, "elsewhere"));
    return false;
  } }), /Cannot restore backup/);
  assert.deepEqual(f.calls, [[false, f.candidate]]);
  assert.equal(identity(join(f.stage, "previous.app")), f.original);
});

test("older signed builds still launch from the lowercase path their updater requires", async t => {
  const f = fixture(t);
  rmSync(join(f.next, "Contents/Resources/app/scripts/mac-app.mjs"));
  const legacy = join(f.dir, "nimis.app");
  await f.run({ open: (_, app) => assert.equal(app, legacy) });
  assert.equal(findInstallation([f.dir]), legacy);
  assert.equal(identity(legacy), f.candidate);
});

test("only a new version that could be replaced is told it's watched", () => {
  const env = (fallback, commit, original = "1:2") => launchEnv({ runRoot: "/run", id: "asked", fallback, commit, original });
  assert.deepEqual(env(false, "abc"), { NIMIS_RUN_DIR: "/run", NIMIS_LAUNCH_ID: "asked", NIMIS_LAUNCH_FELL_BACK: "0", NIMIS_LAUNCH_WATCHED: "1" });
  assert.deepEqual(env(true, "abc"), { NIMIS_RUN_DIR: "/run", NIMIS_LAUNCH_ID: "asked", NIMIS_LAUNCH_FELL_BACK: "1", NIMIS_LAUNCH_FAILED_UPDATE: "1" });
  // A restart of the same version is no update.
  assert.deepEqual(env(true, ""), { NIMIS_RUN_DIR: "/run", NIMIS_LAUNCH_ID: "asked", NIMIS_LAUNCH_FELL_BACK: "1" });
  // A first install has no version to go back to.
  assert.deepEqual(env(false, "abc", ""), { NIMIS_RUN_DIR: "/run", NIMIS_LAUNCH_ID: "asked", NIMIS_LAUNCH_FELL_BACK: "0" });
  assert.deepEqual(env(false, ""), { NIMIS_RUN_DIR: "/run", NIMIS_LAUNCH_ID: "asked", NIMIS_LAUNCH_FELL_BACK: "0" });
});

test("swaps two apps in one step, or leaves both alone", { skip: macOnly }, t => {
  const dir = mkdtempSync(join(tmpdir(), "update é '\" "));
  t.after(() => rmSync(dir, { recursive: true }));
  const [a, b] = ["-a.app", "b.app"].map(name => join(dir, name));
  mkdirSync(a);
  mkdirSync(b);
  const ids = [identity(a), identity(b)];
  assert.equal(exchange(a, b), true);
  assert.deepEqual([identity(b), identity(a)], ids);
  assert.equal(exchange(a, join(dir, "missing.app")), false);
  assert.equal(identity(a), ids[1]);
});

const swapFolders = (a, b) => {
  renameSync(a, a + ".aside");
  renameSync(b, a);
  renameSync(a + ".aside", b);
  return true;
};

test("a swap keeps the old version until readiness, and swaps back if it doesn't start", async t => {
  for (const starts of [true, false]) {
    const f = fixture(t);
    const swaps = [];
    const update = f.run({
      swap: (a, b) => { swaps.push([a, b]); return swapFolders(a, b); },
      ready: async () => {
        assert.equal(identity(f.target), f.candidate);
        assert.equal(identity(join(f.stage, "previous.app")), f.original);
        return starts;
      },
    });
    if (starts) await update;
    else await assert.rejects(update, /did not report ready/);
    assert.equal(identity(f.target), starts ? f.candidate : f.original);
    assert.deepEqual(f.calls, starts ? [[false, f.candidate]] : [[false, f.candidate], "stop", [true, f.original]]);
    assert.deepEqual(swaps, [[f.target, f.next], ...(starts ? [] : [[f.target, join(f.stage, "previous.app")]])]);
    if (!starts) assert.equal(identity(join(f.stage, "failed.app")), f.candidate);
  }
});

test("opens the old version again even if nothing more can be written", async t => {
  const f = fixture(t);
  // As a full disk does: the swaps work, and no folder can be made for the renames after them.
  for (const name of ["previous.app", "failed.app"]) mkdirSync(join(f.stage, name));
  await assert.rejects(f.run({ swap: swapFolders }), /EEXIST/);
  assert.equal(identity(f.target), f.original);
  assert.deepEqual(f.calls, ["stop", [true, f.original]]);
});

test("moves the apps one at a time where they can't be swapped", async t => {
  const f = fixture(t);
  await assert.rejects(f.run({ swap: () => false, ready: async () => false }), /did not report ready/);
  assert.equal(identity(f.target), f.original);
  assert.equal(identity(join(f.stage, "failed.app")), f.candidate);
});

const script = new URL("../scripts/mac-update.mjs", import.meta.url).href;
// Runs an update in a process of its own that's killed at its nth change to the files.
function killedUpdate(t, n, { swap, starts }) {
  const dir = mkdtempSync(join(tmpdir(), "update-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const stage = join(dir, ".nimis-Ab12Cd");
  const target = join(dir, "Nimis.app");
  for (const [app, version] of [[target, "old"], [join(stage, "Nimis.app"), "new"]]) {
    mkdirSync(join(app, "Contents/Resources/app/scripts"), { recursive: true });
    writeFileSync(join(app, "Contents/Resources/app/scripts/mac-app.mjs"), "");
    writeFileSync(join(app, version), "");
  }
  const { signal, status, stderr } = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import fs from "node:fs";
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    let left = ${n};
    const counted = (object, name) => {
      const real = object[name];
      object[name] = (...args) => {
        if (!left--) process.kill(process.pid, "SIGKILL");
        return real(...args);
      };
    };
    const { exchange, replace, takeLock } = await import(${JSON.stringify(script)});
    const { findInstallation, identity } = await import(${JSON.stringify(new URL("../scripts/mac-app.mjs", import.meta.url).href)});
    const [dir, stage, target] = ${JSON.stringify([dir, stage, target])};
    takeLock(dir);
    for (const name of ["mkdirSync", "renameSync", "rmdirSync"]) counted(fs, name);
    counted(child, "execFileSync");
    syncBuiltinESMExports();
    await replace({ stage, target, roots: [dir], original: identity(target), commit: "abc", ${swap ? "swap: exchange," : ""}
      validate() {}, running: () => false, open() {}, stop: async () => {}, ready: async () => ${starts} }).catch(() => {});
  `], { encoding: "utf8" });
  assert.ok(signal === "SIGKILL" || status === 0, stderr);
  return { dir, stage, target, finished: status === 0 };
}
const installedIn = dir => {
  const app = findInstallation([dir]);
  return app && readdirSync(app).find(name => ["old", "new"].includes(name));
};

for (const starts of [true, false]) {
  test(`an update that ${starts ? "starts" : "fails"} always leaves an app, wherever it's killed`, { skip: macOnly }, t => {
    let kills = 0;
    for (;; kills++) {
      const { dir, finished } = killedUpdate(t, kills, { swap: true, starts });
      const left = installedIn(dir);
      assert.ok(left, `no app left by a kill at ${kills}`);
      if (finished) {
        assert.equal(left, starts ? "new" : "old");
        break;
      }
      // The repair leaves whichever is installed.
      const held = takeLock(dir);
      assert.equal(restorePrevious({ parent: dir, find: () => findInstallation([dir]), validate: () => assert.fail("nothing to check") }), undefined);
      assert.equal(installedIn(dir), left);
      releaseLock(dir, held);
    }
    assert.ok(kills >= (starts ? 3 : 6), `only ${kills} kills`);
  });

  test(`the repair finds an app wherever an update that ${starts ? "starts" : "fails"} is killed between two moves`, { skip: macOnly }, t => {
    let restored = 0;
    for (let n = 0; ; n++) {
      const { dir, finished } = killedUpdate(t, n, { starts });
      if (finished) break;
      const before = installedIn(dir);
      const held = takeLock(dir);
      const app = restorePrevious({ parent: dir, find: () => findInstallation([dir]), validate() {} });
      releaseLock(dir, held);
      assert.equal(!!app, !before);
      assert.equal(installedIn(dir), before ?? "old");
      if (app) restored++;
    }
    assert.ok(restored >= (starts ? 2 : 4), `only restored ${restored}`);
  });
}

test("never takes a lock from an owner that's alive, or an older version's", { skip: macOnly }, async t => {
  const { dir } = fixture(t);
  const lock = join(dir, ".nimis-update.lock");
  // Its owner takes it, passes it on and ends, as preparing an update does. The one it's passed to stops only when killed.
  const owner = execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import { spawn } from "node:child_process";
    const { takeLock } = await import(${JSON.stringify(script)});
    const held = takeLock(${JSON.stringify(dir)});
    const updater = spawn("/bin/sleep", ["60"], { detached: true, stdio: ["ignore", "ignore", "ignore", held] });
    console.log(updater.pid);
    updater.unref();
  `], { encoding: "utf8" });
  const kill = () => { try { process.kill(+owner, "SIGKILL"); } catch { /* Already gone. */ } };
  t.after(kill);
  const old = new Date(0);
  utimesSync(join(lock, "held"), old, old); // Its age says nothing.
  assert.throws(() => takeLock(dir), /in progress$/);
  assert.ok(existsSync(join(lock, "held")));
  kill();
  let held;
  for (let i = 0; held === undefined; i++) {
    try { held = takeLock(dir); }
    catch (error) {
      if (i === 100) throw error;
      await new Promise(ok => setTimeout(ok, 50));
    }
  }
  assert.throws(() => takeLock(dir), /in progress$/);
  releaseLock(dir, held);
  assert.equal(existsSync(lock), false);
  mkdirSync(lock);
  assert.throws(() => takeLock(dir), /older version of Nimis left .*nimis-update\.lock behind/);
  assert.ok(existsSync(lock));
});

test("puts back only the newest set-aside version that passes its checks, and only with no app installed", async t => {
  const { dir, target } = fixture(t);
  const add = async name => {
    const app = join(dir, name, "previous.app");
    mkdirSync(join(app, "Contents/Resources/app/scripts"), { recursive: true });
    writeFileSync(join(app, "Contents/Resources/app/scripts/mac-app.mjs"), "");
    await new Promise(ok => setTimeout(ok, 20)); // Later than the next one, by the clock.
    return identity(app);
  };
  const ids = [await add(".nimis-zzzzz1"), await add(".nimis-aaaaa2"), await add(".nimis-mmmmm3")];
  await add(".nimis-notes"); // Not a staging folder's name.
  writeFileSync(join(target, "installed"), "");
  const restore = validate => restorePrevious({ parent: dir, find: () => findInstallation([dir]), validate });
  assert.equal(restore(() => assert.fail("must not look")), undefined);
  rmSync(target, { recursive: true });
  assert.equal(restore(() => { throw Error("bad signature"); }), undefined);
  assert.ok(!existsSync(target));
  // An app that turns up during the checks stays.
  assert.throws(() => restore(() => mkdirSync(target, { recursive: true })), /changed during repair/);
  assert.equal(restore(app => { if (identity(app) === ids[2]) throw Error("bad signature"); }), target);
  assert.equal(identity(target), ids[1]);
  assert.equal(identity(join(dir, ".nimis-mmmmm3/previous.app")), ids[2]);
});

test("clears only what updates left before a version started", t => {
  const { dir, target } = fixture(t);
  for (const name of [".nimis-Ab12Cd", ".nimis-Ef34Gh", ".nimis-other-folder"]) mkdirSync(join(dir, name, "previous.app"), { recursive: true });
  for (const name of [".nimis-Ab12Cd", ".nimis-other-folder"]) writeFileSync(join(dir, name, "started"), "");
  clearStarted(dir);
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith(".nimis-")).sort(), [".nimis-Ef34Gh", ".nimis-other-folder"]);
  assert.ok(existsSync(target));
});
