import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findInstallation, identity, matchesPath } from "../scripts/mac-app.mjs";
import { handoffValidator, launchEnv, publish, replace } from "../scripts/mac-update.mjs";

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
