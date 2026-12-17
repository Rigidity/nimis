import { state } from "./hosted.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const profile = join(state, "profile");
const executable = "dist/mac/Nimis.app/Contents/MacOS/nimis";
const marker = "incognitoPackagedFixture498";
const home = process.env.HOME;
mkdirSync(join(state, "tmp"));
function launch(args) {
  const result = spawnSync(executable, args, {
    timeout: 90000, killSignal: "SIGKILL", encoding: "utf8",
    env: {
      HOME: home, CFFIXED_USER_HOME: home, TMPDIR: join(state, "tmp") + "/",
      NIMIS_SMOKE_DIR: state, PATH: "/usr/bin:/bin", SHELL: "/bin/sh",
    },
  });
  assert.ifError(result.error);
  assert(!existsSync(join(state, "network-attempt")));
  const logs = result.stdout + result.stderr;
  assert(!logs.includes(marker) && !logs.includes("privatePackagedFixture782"), "conversation in process output");
  console.log(logs);
  return result;
}

assert.deepEqual(readdirSync(profile), []);
assert.equal(launch([]).signal, "SIGKILL");
const orphan = readFileSync(join(state, "interrupt"), "utf8");
assert.match(orphan, /^incognito-[a-f0-9-]{36}$/);
assert.equal(readFileSync(join(profile, orphan, "prompt"), "utf8"), marker + "2");
assert(existsSync(join(profile, orphan, "attachment.png")));
assert.equal(launch(["--fixture-restart"]).status, 0);
assert(existsSync(join(state, "finished")));
assert(!readdirSync(profile).some(name => name.startsWith("incognito-")));
for (const name of ["nimis.db", "nimis.db-wal", "nimis.db-shm"]) {
  const path = join(profile, name);
  if (name === "nimis.db" || existsSync(path)) assert(!readFileSync(path).includes(marker), name);
}
console.log("Verified abrupt interruption, startup sweep and fresh conversations");
