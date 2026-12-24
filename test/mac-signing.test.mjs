import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseLock, takeLock } from "../scripts/mac-update.mjs";
import { buildSeal, configuredSigner, requirement, signApproved, signBundle, verifySigner } from "../scripts/mac-signing.mjs";

// These run the real codesign, security and install tools, so they only run on macOS.
const macOnly = process.platform !== "darwin" && "requires macOS";
const pin = "abcdef0123".repeat(4);
const other = "0".repeat(40);
const identity = `  1) ${pin.toUpperCase()} "nimis Local Code Signing"`;
const org = `  2) ${other} "Apple Development: Example"`;
const dr = `identifier "com.rigidity.nimis" and certificate leaf = H"${pin}"`;

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "nimis-signing-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

test("missing, malformed and ambiguous configuration never selects a key", t => {
  const file = join(temporary(t), "pin");
  assert.throws(() => configuredSigner(file), /Cannot read/);
  for (const value of ["", "-", "nimis Local Code Signing", pin.slice(1), pin + "\n" + other]) {
    writeFileSync(file, value);
    assert.throws(() => configuredSigner(file), /fingerprint/);
  }
  writeFileSync(file, pin.toUpperCase() + "\n");
  assert.equal(configuredSigner(file), pin);
});

test("only the pinned, valid, dedicated identity may sign, with no retry on failure", () => {
  for (const list of ["", org, org.replace(other, pin), identity.replace(pin.toUpperCase(), other),
    identity + " (CSSMERR_TP_CERT_EXPIRED)", identity + "\n" + identity]) {
    const calls = [];
    assert.throws(() => signBundle("app", pin, (...args) => { calls.push(args); return list; }), /one valid/);
    assert.deepEqual(calls, [["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"]]);
  }
  const calls = [];
  assert.throws(() => signBundle("app", pin, (...args) => {
    if (args[0] === "/usr/bin/security") return org + "\n" + identity;
    calls.push(args);
    throw Error("Key locked");
  }), /Key locked/);
  assert.deepEqual(calls, [["/usr/bin/codesign", "--force", "--timestamp=none", "--sign", pin, "-r=designated => " + dr, "app"]]);
});

test("requires both the exact embedded requirement and independent signature verification", () => {
  for (const bad of ["identifier \"com.rigidity.nimis\"", requirement(other), dr + " or always", "cdhash H\"" + pin + "\""]) {
    assert.throws(() => verifySigner("app", pin, false, () => "designated => " + bad), /Unexpected/);
  }
  assert.throws(() => verifySigner("app", pin, false, (...args) => {
    if (args[0] === "-d") return "designated => " + dr;
    assert.deepEqual(args, ["--verify", "--strict", "-R=" + dr, "app"]);
    throw Error("Wrong signer");
  }), /Wrong signer/);
});

test("macOS distinguishes two disposable builds and round-trips the stable requirement", { skip: macOnly }, t => {
  const dir = temporary(t);
  const run = (cmd, ...args) => execFileSync("/usr/bin/" + cmd, args, { encoding: "utf8", stdio: "pipe" }).trim();
  assert.equal(run("csreq", "-r=" + requirement(pin), "-t"), dr);
  const seals = ["one", "two"].map(version => {
    const app = join(dir, version + ".app");
    const contents = join(app, "Contents");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    copyFileSync("/usr/bin/true", join(contents, "MacOS/test"));
    writeFileSync(join(contents, "Info.plist"),
      `{ CFBundleIdentifier="org.example.fixture"; CFBundleExecutable=test; CFBundlePackageType=APPL; CFBundleVersion=${version}; }`);
    run("codesign", "--force", "--sign", "-", app);
    run("codesign", "--verify", "--deep", "--strict", app);
    verifySigner(app, pin, true);
    assert.throws(() => verifySigner(app, pin), /Unexpected/);
    assert.notEqual(buildSeal(app, pin), buildSeal(app, other));
    const seal = buildSeal(app, pin);
    const unexpected = () => assert.fail("must reject before looking for a key");
    assert.throws(() => signApproved(app, other, seal, unexpected), /changed since approval/);
    assert.throws(() => signApproved(app, pin, undefined, unexpected), /changed since approval/);
    // The same embedded DR on two different builds is necessary but
    // insufficient. Without a real certificate neither may pass verification.
    run("codesign", "--force", "--sign", "-", "--identifier", "com.rigidity.nimis",
      "-r=designated => " + requirement(pin), app);
    assert.equal(run("codesign", "-d", "-r-", app), "designated => " + dr);
    assert.throws(() => verifySigner(app, pin, false, (...args) => run("codesign", ...args)));
    assert.throws(() => signApproved(app, pin, seal, unexpected), /changed since approval/);
    return seal;
  });
  assert.notEqual(...seals);
});

// Run the real packaging entry point with a tiny packager and a command
// allowlist. Even a regression here must never invoke the real Keychain.
test("staging seals the package without looking up or using a persistent key", { skip: macOnly }, t => {
  const cwd = temporary(t);
  const packager = join(cwd, "node_modules/@electron/packager");
  mkdirSync(packager, { recursive: true });
  mkdirSync(join(cwd, "node_modules/electron"));
  writeFileSync(join(cwd, "node_modules/electron/package.json"), '{"version":"1"}');
  writeFileSync(join(cwd, "mac-signing.sha1"), pin);
  for (const file of ["package-mac.mjs", "package-app.mjs", "mac-app.mjs", "mac-signing.mjs"])
    copyFileSync(new URL("../scripts/" + file, import.meta.url), join(cwd, file));
  writeFileSync(join(packager, "index.js"), `
    import { mkdirSync, writeFileSync } from "node:fs";
    export function packager({ name, executableName = name, appBundleId }) {
      const contents = "packed/" + name + ".app/Contents";
      mkdirSync(contents + "/Resources/app", { recursive: true });
      mkdirSync(contents + "/MacOS");
      writeFileSync(contents + "/MacOS/" + executableName, "", { mode: 0o755 });
      for (const suffix of ["", " (GPU)", " (Plugin)", " (Renderer)"]) {
        const helper = name + " Helper" + suffix;
        const basename = suffix === " (Renderer)" && process.env.BAD_CASE ? "nimis Helper" + suffix : helper;
        const dir = contents + "/Frameworks/" + basename + ".app/Contents";
        mkdirSync(dir + "/MacOS", { recursive: true });
        writeFileSync(dir + "/MacOS/" + helper, "", { mode: 0o755 });
        writeFileSync(dir + "/Info.plist", '<plist version="1.0"><dict>' +
          '<key>CFBundleExecutable</key><string>' + helper + '</string></dict></plist>');
      }
      writeFileSync(contents + "/Info.plist", '<plist version="1.0"><dict>' +
        '<key>CFBundleName</key><string>' + name + '</string>' +
        '<key>CFBundleDisplayName</key><string>' + executableName + '</string>' +
        '<key>CFBundleExecutable</key><string>' + executableName + '</string>' +
        '<key>CFBundleIdentifier</key><string>' + appBundleId + '</string></dict></plist>');
      return ["packed"];
    }
  `);
  writeFileSync(join(cwd, "commands.mjs"), `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const exec = child.execFileSync;
    child.execFileSync = (cmd, args) => {
      if (cmd === "/usr/bin/plutil") return exec(cmd, args, { encoding: "utf8" });
      if (["git", "sips", "iconutil"].includes(cmd)) return "fixture";
      if (cmd === "/usr/bin/codesign" && (args[0] === "--verify" || args.slice(0,4).join(" ") === "--force --deep --sign -")) return "";
      throw Error("Unexpected command " + cmd);
    };
    child.spawnSync = (cmd, args) => {
      if (cmd !== "/usr/bin/codesign" || args[0] !== "-d") throw Error("Unexpected command " + cmd);
      return { status: 0, stderr: "CDHash=${other}" };
    };
    syncBuiltinESMExports();
  `);
  const env = { NIMIS_SMOKE_DIR: cwd };
  const run = (...args) => execFileSync(process.execPath, ["--import", "./commands.mjs", "package-mac.mjs", ...args],
    { cwd, encoding: "utf8", stdio: "pipe", env });
  assert.throws(() => run(), /Expected --stage/);
  assert.match(run("--stage", "main"), new RegExp("^nimis-seal=" + pin + ":" + other + "\\n"));
  assert.ok(readdirSync(join(cwd, "dist/mac")).includes("Nimis.app"));
  const contents = join(cwd, "dist/mac/Nimis.app/Contents");
  assert.ok(readdirSync(join(contents, "MacOS")).includes("nimis"));
  const info = key => execFileSync("/usr/bin/plutil", ["-extract", key, "raw", join(contents, "Info.plist")],
    { cwd, encoding: "utf8" }).trim();
  assert.equal(info("CFBundleName"), "Nimis");
  assert.equal(info("CFBundleDisplayName"), "Nimis");
  assert.equal(info("CFBundleExecutable"), "nimis");
  assert.equal(info("CFBundleIdentifier"), "com.rigidity.nimis");
  for (const suffix of ["", " (GPU)", " (Plugin)", " (Renderer)"]) {
    const helper = info("CFBundleName") + " Helper" + suffix;
    const dir = join(realpathSync.native(contents), "Frameworks", helper + ".app", "Contents");
    const executable = join(dir, "MacOS", helper);
    assert.equal(realpathSync.native(executable), executable);
    assert.equal(execFileSync("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw",
      join(dir, "Info.plist")], { encoding: "utf8" }).trim(), helper);
  }
  assert.throws(() => run("--sign"), /Unexpected command .*security/);
  // A case-insensitive lookup succeeds, but Electron rejects the canonical path.
  env.BAD_CASE = "1";
  assert.throws(() => run("--stage", "main"), /Nimis Helper \(Renderer\)/);
});

function installer(t) {
  const cwd = realpathSync(temporary(t));
  const contents = join(cwd, "dist/mac/Nimis.app/Contents");
  const resources = join(contents, "Resources/app");
  for (const file of ["install-mac.mjs", "mac-app.mjs", "mac-update.mjs", "mac-signing.mjs"])
    copyFileSync(new URL("../scripts/" + file, import.meta.url), join(cwd, file));
  writeFileSync(join(cwd, "mac-signing.sha1"), pin);
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  writeFileSync(join(contents, "MacOS/nimis"), "", { mode: 0o755 });
  for (const file of ["out/main/index.js", "out/main/backend.js", "out/preload/index.cjs", "out/renderer/index.html",
    "assets/icon-512.png", "scripts/mac-signing.mjs", "scripts/mac-app.mjs", "build.json"]) {
    mkdirSync(join(resources, file, ".."), { recursive: true });
    writeFileSync(join(resources, file), '{"commit":"abc"}');
  }
  writeFileSync(join(cwd, "commands.mjs"), `
    import child from "node:child_process";
    import { appendFileSync, cpSync, existsSync, writeFileSync } from "node:fs";
    import { basename } from "node:path";
    const exec = child.execFileSync, spawnSync = child.spawnSync;
    const root = process.env.NIMIS_SMOKE_DIR;
    let launched, token;
    import { syncBuiltinESMExports } from "node:module";
    child.execFileSync = (cmd, args, options) => {
      if (cmd === "/bin/cp") {
        cpSync(args[1], args[2], { recursive: true });
        return "";
      }
      if (cmd === "/usr/bin/plutil") return "com.rigidity.nimis";
      if (cmd === "/usr/bin/codesign" && args[0] === "--verify") {
        // Only the deep check looks inside, not the signer's.
        if (args.includes("--deep") && existsSync(args.at(-1) + "/damaged")) throw Error("a sealed resource is missing or invalid");
        return "";
      }
      if (cmd === "/usr/bin/codesign" && args[0] === "-d")
        return 'designated => ' + (existsSync(args.at(-1) + "/unsigned") ? "anything" : '${dr}');
      if (cmd === "/bin/sync") return "";
      if (cmd === "/usr/bin/osascript") {
        appendFileSync(root + "/swaps", basename(args.at(-2)) + "\\n");
        return exec(cmd, args, options); // Only swaps the fixture's folders.
      }
      if (cmd === "/usr/bin/security") return '${identity}';
      if (cmd === "/usr/bin/codesign" && args[0] === "--force") return "";
      if (cmd === "/usr/bin/pgrep") {
        // Once the new app is open, only the updater is left to hold the lock.
        if (launched) {
          const taker = spawnSync(process.execPath, ["take.mjs"], { cwd: root, encoding: "utf8" });
          appendFileSync(root + "/lock", (taker.status === 0 ? "taken" : /in progress$/m.test(taker.stderr) ? "held" : taker.stderr) + "\\n");
        }
        return launched ? String(process.pid) : "";
      }
      if (cmd === "/bin/ps") return launched + "/Contents/MacOS/nimis" + (args.at(-1) === "comm=" ? "" : " " + token);
      if (cmd === "/usr/bin/open") {
        launched = args.at(-3);
        token = args.at(-1);
        writeFileSync(root + "/nimis.pid", JSON.stringify({ pid: process.pid, dir: launched + "/Contents/Resources/app" }));
        return "";
      }
      throw Error("Unexpected command " + cmd);
    };
    child.spawnSync = (cmd, args) => {
      if (cmd !== "/usr/bin/codesign" || args[0] !== "-d") throw Error("Unexpected command " + cmd);
      return { status: 0, stderr: "CDHash=${other}" };
    };
    const spawn = child.spawn;
    child.spawn = (cmd, args, options) => {
      if (cmd !== process.execPath || args[1] !== "apply") throw Error("Unexpected subprocess");
      return spawn(cmd, ["--import", import.meta.url, ...args], options);
    };
    process.kill = (pid, signal) => {
      if (pid !== process.pid || signal !== 0) throw Error("Unexpected signal");
      return true;
    };
    syncBuiltinESMExports();
  `);
  writeFileSync(join(cwd, "take.mjs"), 'import { takeLock } from "./mac-update.mjs"; takeLock(import.meta.dirname);');
  const run = (...args) => execFileSync(process.execPath, ["--import", "./commands.mjs", "install-mac.mjs", ...args],
    { cwd, encoding: "utf8", stdio: "pipe", env: { NIMIS_SMOKE_DIR: cwd }, timeout: 10_000 });
  return { cwd, run };
}

test("first install publishes Nimis.app and refuses either existing spelling", { skip: macOnly }, t => {
  const { cwd, run } = installer(t);
  const install = () => run("install");
  install();
  assert.ok(readdirSync(cwd).includes("Nimis.app"));
  assert.throws(install, /already exists/);
  rmSync(join(cwd, "Nimis.app"), { recursive: true });
  mkdirSync(join(cwd, "nimis.app/Contents"), { recursive: true });
  assert.throws(install, /already exists/);
  assert.ok(readdirSync(cwd).includes("nimis.app"));
});

for (const spelling of ["Nimis.app", "nimis.app"]) {
  test(`one prepare/apply handoff updates the signed ${spelling} and verifies readiness`, { skip: macOnly }, t => {
    const { cwd, run } = installer(t);
    run("install");
    const current = join(cwd, spelling);
    if (spelling === "nimis.app") renameSync(join(cwd, "Nimis.app"), current);
    const build = "Contents/Resources/app/build.json";
    writeFileSync(join(current, build), '{"commit":"previous"}');
    run("prepare", cwd, "0", "test", "abc", join(current, "Contents/Resources/app"), pin + ":" + other);
    const record = JSON.parse(readFileSync(join(cwd, "nimis.pid")));
    assert.equal(record.dir, join(cwd, "Nimis.app/Contents/Resources/app"));
    assert.equal(JSON.parse(readFileSync(join(record.dir, "build.json"))).commit, "abc");
    // In one step, unless the filename changes too. The updater holds the lock on its own.
    assert.equal(existsSync(join(cwd, "swaps")) ? readFileSync(join(cwd, "swaps"), "utf8") : "", spelling === "Nimis.app" ? "Nimis.app\n" : "");
    const lock = readFileSync(join(cwd, "lock"), "utf8").trim().split("\n");
    assert.deepEqual([...new Set(lock)], ["held"]);
    assert.deepEqual(readdirSync(cwd).filter(name => name.endsWith(".app") || name.startsWith(".nimis-")), ["Nimis.app"]);
  });
}

// What an update leaves when it's killed after it moved the old version aside.
const buildFile = "Contents/Resources/app/build.json";
function cutOff(t) {
  const { cwd, run } = installer(t);
  run("install");
  const stage = join(cwd, ".nimis-Ab12Cd");
  const app = join(cwd, "Nimis.app");
  const previous = join(stage, "previous.app");
  mkdirSync(stage);
  cpSync(app, join(stage, "Nimis.app"), { recursive: true });
  writeFileSync(join(app, buildFile), '{"commit":"previous"}');
  renameSync(app, previous);
  mkdirSync(join(cwd, ".nimis-update.lock"));
  writeFileSync(join(cwd, ".nimis-update.lock/held"), "");
  return { cwd, run, stage, app, previous, commit: () => JSON.parse(readFileSync(join(app, buildFile))).commit };
}

test("installing puts back the version a cut-off update set aside, rather than a new one", { skip: macOnly }, t => {
  const { cwd, run, app, commit } = cutOff(t);
  assert.match(run("install"), /Put back .*Nimis\.app, which an interrupted update had set aside/);
  assert.equal(commit(), "previous");
  assert.ok(!existsSync(join(cwd, ".nimis-update.lock")));
  // It's installed now, so nothing touches it again.
  assert.throws(() => run("install"), /already exists/);
  assert.equal(commit(), "previous");
  assert.ok(existsSync(app));
});

test("a relaunch after a cut-off update puts the previous version back, then updates it", { skip: macOnly }, t => {
  const { cwd, run, commit, stage } = cutOff(t);
  mkdirSync(join(cwd, "Nimis.app")); // Cut off before the app moved into the folder reserved for it.
  assert.match(run("prepare", cwd, "0", "", "abc", "", pin + ":" + other), /Put back/);
  assert.equal(commit(), "abc");
  assert.ok(existsSync(join(stage, "Nimis.app")), "only a version that started clears what's left");
  writeFileSync(join(stage, "started"), "");
  run("prepare", cwd, "0", "", "abc", "", pin + ":" + other);
  assert.deepEqual(readdirSync(cwd).filter(name => name.endsWith(".app") || name.startsWith(".nimis-")), ["Nimis.app"]);
});

// Another signer, a failed codesign --verify, or a missing file.
for (const fault of ["unsigned", "damaged", "incomplete"]) {
  test(`a set-aside version that's ${fault} stays where it is`, { skip: macOnly }, t => {
    const { run, previous, commit } = cutOff(t);
    if (fault === "incomplete") rmSync(join(previous, "Contents/Resources/app/out/main/index.js"));
    else writeFileSync(join(previous, fault), "");
    assert.match(run("install"), /^Installed/);
    assert.equal(commit(), "abc");
    assert.ok(existsSync(previous));
  });
}

test("neither the repair nor an install goes ahead while an update's owner is alive", { skip: macOnly }, t => {
  const { cwd, run, app, previous } = cutOff(t);
  rmSync(join(cwd, ".nimis-update.lock"), { recursive: true });
  const held = takeLock(cwd);
  for (const args of [["install"], ["prepare", cwd, "0", "", "abc", "", pin + ":" + other]])
    assert.throws(() => run(...args), /Another Nimis update is in progress/);
  assert.ok(!existsSync(app));
  assert.ok(existsSync(previous));
  assert.ok(existsSync(join(cwd, ".nimis-update.lock/held")));
  releaseLock(cwd, held);
  assert.match(run("install"), /Put back/);
});
