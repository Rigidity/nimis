import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handoffValidator, identity, replace } from "../scripts/mac-update.mjs";

// No macOS commands or application processes. Only the renames are real.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "update-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const stage = join(dir, "stage");
  const target = join(dir, "nimis.app");
  const next = join(stage, "nimis.app");
  mkdirSync(next, { recursive: true });
  mkdirSync(target);
  const calls = [];
  const original = identity(target);
  const candidate = identity(next);
  const run = overrides => replace({
    stage, target, original, commit: "abc",
    validate: (app, sha) => {
      if (app === next) assert.equal(sha, "abc");
    },
    running: () => false,
    open: fallback => calls.push([fallback, identity(target)]),
    ready: async () => true,
    stop: async () => calls.push("stop"),
    ...overrides,
  });
  return { stage, target, next, original, candidate, calls, run };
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
