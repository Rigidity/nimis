// Linux CI: takes the AppImage `npm run install:linux` installed through its real life: first start
// from the menu entry, updates that fail, one that's cut off, and ones built in the app and by `npm run relaunch`.
// It uses the real install and profile paths and sudo, so it only runs on GitHub's disposable runners:
//   xvfb-run -a node_modules/.bin/tsx test/linux-package.ts
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// @ts-expect-error Plain JavaScript, shared with the updater.
import { digest } from "../scripts/linux-app.mjs";
import { defaultDatabasePath, defaultRunRoot, electronBinary, isAlive, launchWhenExited, processesUsing, readPidFile } from "../src/main/relaunch";

if (process.platform !== "linux" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
  throw new Error("This replaces the user's installed Nimis and profile. It only runs on a GitHub-hosted runner.");

const root = join(homedir(), ".local/opt/nimis");
const app = join(root, "app");
const image = join(app, "Nimis.AppImage");
const launcher = join(root, "nimis-launch");
const entry = join(homedir(), ".local/share/applications/nimis.desktop");
const runRoot = defaultRunRoot();
const database = defaultDatabasePath();
const built = JSON.parse(readFileSync("dist/linux/app/build.json", "utf8")).commit as string;

let stepStarted = Date.now();
function step(name: string): void {
  console.log(`\n== ${name} (previous step ${Math.round((Date.now() - stepStarted) / 1000)} s)`);
  stepStarted = Date.now();
}
async function until<T>(what: string, check: () => T | null | undefined | false | Promise<T | null | undefined | false>, seconds = 60): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
/** The processes `match` accepts, by what they run and their command line. */
function processes(match: (exe: string, command: string) => boolean): number[] {
  return readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/.test(pid) && match(readlinkSync(`/proc/${pid}/exe`), readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "));
    } catch {
      return false;
    }
  }).map(Number);
}
const serving = () => processes((exe) => exe === image);
/** The installed app once it has started, as a process other than `not`. */
const started = (commit: string, not?: number, seconds?: number) => until(`${commit.slice(0, 7)} to start`, () => {
  const record = readPidFile(runRoot);
  if (!record || record.pid === not || !isAlive(record.pid)) return null;
  assert.equal(record.dir, app);
  return commitIn(app) === commit ? record.pid : null;
}, seconds);
/** The commit in an app folder, or null while it's being moved. */
function commitIn(dir: string): string | null {
  try {
    return JSON.parse(readFileSync(join(dir, "build.json"), "utf8")).commit;
  } catch {
    return null;
  }
}
async function quit(pid: number): Promise<void> {
  process.kill(pid, "SIGTERM");
  await until("Nimis to quit", () => !isAlive(pid) && serving().length === 0);
}
let logRead = 0;
/** What launch.log gained since the last call. */
function newLog(): string {
  const log = readFileSync(join(runRoot, "launch.log"), "utf8");
  const added = log.slice(logRead);
  logRead = log.length;
  return added;
}
/** Whether an updater opened the app for `id`, telling it that it fell back or not. */
function openedFor(pid: number, id: string, fellBack: boolean): void {
  const environment = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  assert(environment.includes(`NIMIS_LAUNCH_ID=${id}`));
  assert(environment.includes(`NIMIS_LAUNCH_FELL_BACK=${fellBack ? 1 : 0}`));
}
const stages = () => readdirSync(root).filter((name) => name.startsWith(".stage-"));
async function settled(): Promise<void> {
  await until("the updater to finish", () => stages().length === 0);
  // Nothing it started may keep its lock.
  await until("the update lock", () => spawnSync("flock", ["-n", join(root, "update.lock"), "true"]).status === 0, 10);
}
/** The desktop's menu: its own short PATH, and nothing of this terminal's. */
const menu = { HOME: homedir(), DISPLAY: process.env.DISPLAY!, XAUTHORITY: process.env.XAUTHORITY ?? "", SHELL: "/bin/bash", PATH: "/usr/bin:/bin" };
const read = (query: string) => {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare(query).get();
  } finally {
    db.close();
  }
};

step("Refuses to start without the sandbox, and says how to set it up");
assert.equal(readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim(), "1", "the runner no longer restricts user namespaces, so this proves nothing");
// A menu click shows nothing it prints, only the dialog.
const dialogs = mkdtempSync(join(tmpdir(), "nimis-dialog-"));
writeFileSync(join(dialogs, "zenity"), `#!/bin/sh\ncat > "${dialogs}/shown"\n`, { mode: 0o755 });
const refused = spawnSync(launcher, { encoding: "utf8", env: { ...menu, PATH: `${dialogs}:${menu.PATH}` }, timeout: 30_000 });
console.log(refused.stderr);
assert.equal(refused.status, 1);
assert.equal(readFileSync(join(dialogs, "shown"), "utf8"), refused.stderr);
// A relaunch from a checkout, which may have its sandbox set up already, says the same before anything quits.
await assert.rejects(async () => launchWhenExited(runRoot, process.cwd(), null, { commit: built, macSeal: readFileSync("dist/linux/app/seal", "utf8") }), /apparmor_parser/);
// launch.sh asks the AppImage itself which AppArmor profile it gets. The process serving its files closes
// just after it answers, up to 60 ms later on a busy runner. Nothing else may have opened.
await until("the AppImage the AppArmor check ran to close", () => {
  const left: string[] = [];
  processes((exe, command) => exe === image && left.push(command) > 0);
  // One that's exiting may have no command line any more.
  assert.deepEqual(left.filter((command) => command && !command.includes("/proc/self/attr/current")), []);
  return left.length === 0;
}, 10);
const fusermount = realpathSync("/usr/bin/fusermount3");
execFileSync("sudo", ["chmod", "u-s", fusermount]);
assert.match(spawnSync(launcher, { encoding: "utf8", env: menu, timeout: 30_000 }).stderr, /sudo apt install fuse3/);
execFileSync("sudo", ["chmod", "u+s", fusermount]);
const commands = refused.stderr.split("\n").filter((line) => line.startsWith("sudo "));
assert.equal(commands.length, 2);
assert(!existsSync(database));
for (const command of commands) execFileSync("sh", ["-c", command], { stdio: "inherit" });

step("Keeps what a checkout install left");
const checkout = spawn(electronBinary(process.cwd()), [process.cwd()], { stdio: "inherit" });
await until("the checkout to start", () => readPidFile(runRoot)?.pid === checkout.pid);
const db = new DatabaseSync(database);
db.exec("CREATE TABLE ci_marker (value TEXT); INSERT INTO ci_marker VALUES ('from the checkout')");
db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('relaunchPolicy', '\"approve\"')").run();
// Gives Nimis something to run git for once it's open.
db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES ('ci', 'nimis', ?, 1)").run(process.cwd());
db.close();
checkout.kill("SIGTERM");
await until("the checkout to quit", () => checkout.exitCode !== null || checkout.signalCode !== null);
await until("its profile to be free", async () => (await processesUsing(database))?.length === 0);

step("Starts from the menu entry");
// Commands only the login shell's PATH has, which note the environment Nimis runs them in.
const probe = mkdtempSync(join(tmpdir(), "nimis-login-path-"));
const seen = join(probe, "seen");
mkdirSync(seen);
for (const [name, then] of [["claude", "exit 1"], ["codex", "exit 1"], ["gh", "exit 1"], ["git", 'exec /usr/bin/git "$@"']])
  writeFileSync(join(probe, name), `#!/bin/sh\nenv > "${probe}/$$" && mv "${probe}/$$" "${seen}/${name}.$$"\n${then}\n`, { mode: 0o755 });
const profile = [".bash_profile", ".bash_login", ".profile"].map((name) => join(homedir(), name)).find((file) => existsSync(file)) ?? join(homedir(), ".profile");
// Startup files may also leave something running, such as an ssh-agent. It mustn't hold up an update.
appendFileSync(profile, `\nexport PATH="${probe}:${dirname(process.execPath)}:$PATH"\nsetsid sleep 3600 >/dev/null 2>&1 &\n`);
execFileSync("desktop-file-validate", [entry], { stdio: "inherit" });
execFileSync("gio", ["launch", entry], { env: menu, stdio: "inherit" });
let pid = await started(built);
assert((await processesUsing(database))?.some((opener) => processes((exe) => /^\/tmp\/\.mount_[^/]+\/nimis$/.test(exe)).includes(opener)), "the app uses another database");
assert.equal((read("SELECT value FROM ci_marker") as { value: string }).value, "from the checkout");
const windows = execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" }).split("\n").filter((line) => /nimis/i.test(line));
console.log(windows.join("\n"));
const wmClass = /^StartupWMClass=(.+)$/m.exec(readFileSync(entry, "utf8"))![1];
assert(windows.some((line) => line.includes(`"Nimis": ("nimis" "${wmClass}")`)), `the window's class isn't ${wmClass}`);

const mounted = readlinkSync(`/proc/${pid}/exe`);
assert.match(mounted, /^\/tmp\/\.mount_[^/]+\/nimis$/);
const running = (type: string) => processes((exe, command) => exe === mounted && command.includes(type));
assert.equal(processes((_exe, command) => command.includes("--no-sandbox")).length, 0);
const renderer = running("--type=renderer")[0];
const status = readFileSync(`/proc/${renderer}/status`, "utf8");
assert.match(status, /^NSpid:\s+\d+\s+\d+/m, "the renderer has no namespace of its own");
assert.match(status, /^Seccomp:\s+2$/m);
const [ran] = await until("Nimis to run a command from the login shell's PATH", () => {
  const files = readdirSync(seen);
  return files.length > 0 && files;
});
console.log(`Ran ${ran}`);
const environment = readFileSync(join(seen, ran), "utf8").split("\n");
assert(environment.some((line) => line.startsWith(`PATH=${probe}:`)));
assert.deepEqual(environment.filter((line) => /^(APPIMAGE|APPDIR|ARGV0|OWD)=/.test(line)), []);

step("A second click leaves the first one running, alone");
execFileSync(launcher, { env: menu, stdio: "inherit", timeout: 30_000 });
assert.equal(readPidFile(runRoot)?.pid, pid);
await until("the second one to be gone", () => serving().length === 1);

step("Packages a build that doesn't start");
const slot = mkdtempSync(join(tmpdir(), "nimis-broken-"));
execFileSync(image, ["--appimage-extract"], { cwd: slot, stdio: "ignore" });
const appDir = join(slot, "squashfs-root");
writeFileSync(join(appDir, "resources/app/out/main/index.js"), "if (process.env.NIMIS_TEST_HANG) setInterval(() => {}, 1000);\nelse process.exit(3);\n");
const next = join(slot, "dist/linux/app");
cpSync(app, next, { recursive: true });
rmSync(join(next, "Nimis.AppImage"));
const tools = join(homedir(), ".cache/nimis-packaging");
const tool = (name: string) => join(tools, readdirSync(tools).find((file) => file.startsWith(name + "-"))!);
execFileSync(tool("appimagetool"), ["--appimage-extract-and-run", "--no-appstream", "--runtime-file", tool("runtime"), appDir, join(next, "Nimis.AppImage")],
  { stdio: "ignore", env: { ...process.env, ARCH: "x86_64" } });
const broken = "f".repeat(40);
writeFileSync(join(next, "build.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(next, "build.json"), "utf8")), commit: broken }));
const seal: string = digest(next);
writeFileSync(join(next, "seal"), seal);
const update = () => launchWhenExited(runRoot, slot, pid, { commit: broken, macSeal: seal, fallback: app, relaunchId: "ci-update" });

step("Refuses a build that isn't the approved one");
await assert.rejects(async () => launchWhenExited(runRoot, slot, pid, { commit: broken, fallback: app }), /Missing the approved build's checksum/);
/** Changes a package and seals it again, so only the approved checksum can tell. */
function swap(dir: string): void {
  appendFileSync(join(dir, "icon.png"), "swapped");
  writeFileSync(join(dir, "seal"), digest(dir));
}
const good = readFileSync(join(next, "icon.png"));
swap(next);
await assert.rejects(async () => update(), /doesn't match its checksum/);
writeFileSync(join(next, "icon.png"), good);
writeFileSync(join(next, "seal"), seal);
assert.equal(digest(next), seal);
assert(isAlive(pid));
assert.equal(commitIn(app), built);
await settled();
newLog();
// Swapped after it was staged and checked, while the updater waits for Nimis to quit.
await update();
swap(join(root, stages()[0], "app"));
process.kill(pid, "SIGTERM");
pid = await started(built, pid);
await settled();
const swapped = newLog();
assert.match(swapped, /doesn't match its checksum/);
assert.doesNotMatch(swapped, /did not report ready/, "the swapped package was opened");
openedFor(pid, "ci-update", true);

step("Restarts the version it runs");
await launchWhenExited(runRoot, app, pid, { fallback: app, relaunchId: "ci-restart" });
process.kill(pid, "SIGTERM");
pid = await started(built, pid);
await settled();
openedFor(pid, "ci-restart", false);
newLog();

step("Rolls back when the new version doesn't start");
await update();
assert(stages().length === 1);
process.kill(pid, "SIGTERM");
pid = await started(built, pid);
await settled();
assert.match(newLog(), /did not report ready/);
openedFor(pid, "ci-update", true);
assert.equal(digest(app), readFileSync(join(app, "seal"), "utf8"));

step("Rolls back when the new version never finishes starting");
process.env.NIMIS_TEST_HANG = "1";
await update();
process.kill(pid, "SIGTERM");
await until("the new version to be tried", () => commitIn(app) === broken, 30);
pid = await started(built, pid, 150);
await settled();
assert.match(newLog(), /did not report ready/);

step("Goes back to the old version when an update is cut off");
await update();
delete process.env.NIMIS_TEST_HANG;
process.kill(pid, "SIGTERM");
await until("the new version to be in place and running", () => commitIn(app) === broken && serving().length === 1 && !isAlive(pid));
const updater = processes((_exe, command) => command.includes("install-linux.mjs apply"));
assert.equal(updater.length, 1);
const hung = processes((exe) => /^\/tmp\/\.mount_[^/]+\/nimis$/.test(exe));
for (const victim of [...updater, ...serving(), ...hung]) spawnSync("kill", ["-9", String(victim)]);
await until("everything to be gone", () => serving().length === 0);
assert.equal(commitIn(app), broken);
execFileSync("gio", ["launch", entry], { env: menu, stdio: "inherit" });
pid = await started(built, pid);
await settled();
assert.match(newLog(), /cut off, so Nimis went back/);

/** A new commit on a branch of the remote updates come from. */
function publish(branch: string): string {
  const remote = execFileSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
  assert(remote.startsWith("/"), "expected a local remote");
  const commit = execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.com", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", branch], { encoding: "utf8" }).trim();
  execFileSync("git", ["push", "--quiet", remote, `${commit}:refs/heads/${branch}`], { stdio: "inherit" });
  return commit;
}
function updated(branch: string): void {
  assert.equal(JSON.parse(readFileSync(join(app, "build.json"), "utf8")).branch, branch);
  assert.equal((read("SELECT value FROM ci_marker") as { value: string }).value, "from the checkout");
  assert.equal(digest(app), readFileSync(join(app, "seal"), "utf8"));
}

step("Updates from inside the app, as Settings does");
await quit(pid);
spawn(launcher, ["--remote-debugging-port=9333", "--remote-allow-origins=*"], { env: menu, stdio: "inherit", detached: true }).unref();
pid = await started(built, pid);
const page = await until("the window", async () => {
  const targets = (await (await fetch("http://127.0.0.1:9333/json")).json()) as { type: string; webSocketDebuggerUrl: string }[];
  return targets.find((target) => target.type === "page");
});
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, fail) => {
  socket.onopen = ok;
  socket.onerror = fail;
});
let calls = 0;
/** Runs an expression in Nimis's own page. */
function evaluate<T>(expression: string): Promise<T> {
  const id = ++calls;
  return new Promise((ok, fail) => {
    const receive = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== id) return;
      socket.removeEventListener("message", receive);
      if (message.result?.exceptionDetails) fail(new Error(JSON.stringify(message.result.exceptionDetails)));
      else ok(message.result?.result?.value);
    };
    socket.addEventListener("message", receive);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}
const inApp = publish("ci/in-app");
await evaluate('window.nimis.buildForRelaunch("ci/in-app")');
const state = await until("the build", async () => {
  const { state } = await evaluate<{ state: { status: string; error?: string; commit?: string; macSeal?: string } }>("window.nimis.relaunchInfo()");
  assert.notEqual(state.status, "failed", state.error);
  return state.status === "ready" && state;
}, 300);
assert.equal(state.commit, inApp);
assert.match(state.macSeal!, /^sha256:/);
// It quits, so there may be no answer.
void evaluate(`window.nimis.relaunch(null, ${JSON.stringify(state.macSeal)})`).catch(console.error);
pid = await started(inApp, pid, 120);
socket.close();
await settled();
updated("ci/in-app");

step("Updates to a branch with npm run relaunch");
const commit = publish("ci/update");
execFileSync("npm", ["run", "relaunch", "--", "ci/update"], { stdio: "inherit" });
pid = await started(commit, pid, 120);
await settled();
updated("ci/update");

step("Quits, and opens again from the menu");
await quit(pid);
execFileSync("gio", ["launch", entry], { env: menu, stdio: "inherit" });
await quit(await started(commit, pid));
step("Done");
