// Builds and packages the Mac app as Settings does, starts it from the package and quits it. Runs in
// CI's macOS job, and elsewhere only when asked, as it opens a Nimis window for a few seconds:
//   NIMIS_TEST_PACKAGE=1 pnpm test src/test/packagedMac.test.ts
// It packages the last commit in a temporary folder, without the checkout's uncommitted changes.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import { readPidFile } from "../main/relaunch";
import { connectPage } from "./devtools";
import { sh } from "./helpers";

const checkout = resolve(import.meta.dirname, "../..");
const wanted = process.env.GITHUB_ACTIONS === "true" || process.env.NIMIS_TEST_PACKAGE === "1";
const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

it.skipIf(process.platform !== "darwin" || !wanted)("starts the packaged Mac app and quits it", { timeout: 400_000 }, async ({ signal }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nimis-package-")));
  const source = join(root, "source");
  const home = join(root, "home");
  const smoke = join(root, "smoke");
  const app = join(root, "Nimis.app");
  const appDir = join(app, "Contents/Resources/app");
  const executable = join(app, "Contents/MacOS/nimis");
  // TMPDIR too: the packager empties its folder there first, which another build may be using.
  const run = (command: string, args: string[], cwd = source, env: NodeJS.ProcessEnv = {}) =>
    promisify(execFile)(command, args, { cwd, env: { ...process.env, TMPDIR: root, NIMIS_SMOKE_DIR: smoke, ...env }, signal, timeout: 180_000, maxBuffer: 1e8 });
  let child: ChildProcess | undefined;
  let exited: Promise<number | string | null> | undefined;
  // Runs even if the test times out.
  onTestFinished(async () => {
    child?.kill("SIGKILL");
    await exited;
    // macOS notes each app it opens; forget this one, which has the installed Nimis's identifier.
    await promisify(execFile)(lsregister, ["-u", app]).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }, 60_000);

  mkdirSync(home);
  mkdirSync(smoke);
  await run("git", ["clone", "--quiet", checkout, source], root);
  // Vitest and Vite keep caches in node_modules (.vitest-cache, .vite, .vite-temp), whose files come and go
  // while other tests run.
  const modules = readdirSync(join(checkout, "node_modules")).filter((name) => !name.startsWith(".vite"));
  mkdirSync(join(source, "node_modules"));
  // -c clones the files on APFS, which takes no space and little time.
  await run("cp", ["-Rc", ...modules, join(source, "node_modules")], join(checkout, "node_modules"));
  await run("pnpm", ["run", "build"]);
  // The page's script is minified, for phones, and keeps the function names that the error page and the
  // performance monitor show. The styles keep the -webkit- rules that only Safari needs.
  const assets = join(source, "out/renderer/assets");
  const page = readFileSync(join(source, "out/renderer/index.html"), "utf8");
  const script = readFileSync(join(assets, /assets\/(index-[^"]+\.js)"/.exec(page)![1]), "utf8");
  expect(script).toMatch(/\bbuildTimeline\b/);
  expect(script).not.toContain("buildTimeline(events");
  expect(readFileSync(join(assets, /assets\/(index-[^"]+\.css)"/.exec(page)![1]), "utf8")).toContain("-webkit-user-select");
  // A staged package is signed ad hoc. It only needs a fingerprint to name in its seal.
  writeFileSync(join(smoke, "mac-signing.sha1"), "0".repeat(40));
  // As running the tests in the source would leave there.
  mkdirSync(join(source, "node_modules/.vitest-cache"));
  writeFileSync(join(source, "node_modules/.vitest-cache/module"), "");
  await run(process.execPath, ["scripts/package-mac.mjs", "--stage", "ci"]);
  // Away from the source, whose node_modules would stand in for anything missing from the package.
  renameSync(join(source, "dist/mac/Nimis.app"), app);
  expect(readdirSync(join(appDir, "node_modules")).filter((name) => name.startsWith(".vite"))).toEqual([]);

  // What only a session or Read aloud would load: Claude Code itself and a native module.
  await run(join(appDir, `node_modules/@anthropic-ai/claude-agent-sdk-darwin-${process.arch}/claude`), ["--version"], root, { HOME: home });
  await run(executable, ["-e", 'require("sherpa-onnx-node")'], appDir, { ELECTRON_RUN_AS_NODE: "1" });

  const nimis = (child = spawn(executable, ["--remote-debugging-port=0", "--remote-allow-origins=*", "--use-mock-keychain"], {
    stdio: "inherit",
    env: { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: root, NIMIS_SMOKE_DIR: smoke, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
  }));
  const ended = (exited = new Promise((done) => {
    nimis.once("exit", (code, signal) => done(signal ?? code));
    nimis.once("error", (err) => done(err.message));
  }));
  const started = async () => {
    // Written once the window's page has loaded and the backend has started.
    await vi.waitFor(() => expect(readPidFile(join(smoke, "run"))).toEqual({ pid: nimis.pid, dir: appDir }), { timeout: 60_000, interval: 200 });
    const port = readFileSync(join(smoke, "profile/DevToolsActivePort"), "utf8").split("\n")[0];
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const page = await connectPage(targets.find((target) => target.type === "page")!.webSocketDebuggerUrl);
    // The page has drawn itself, and its calls reach the backend.
    await vi.waitFor(async () => expect(await page.evaluate("document.getElementById('root').innerText")).toContain("New thread"), { timeout: 15_000, interval: 200 });
    expect(await page.evaluate("window.nimis.relaunchInfo()")).toMatchObject({ running: { commit: sh(source, "rev-parse", "HEAD") } });
    page.close();
  };
  await Promise.race([started(), ended.then((how) => Promise.reject(new Error(`Nimis quit while starting (${how})`)))]);
  nimis.kill("SIGTERM");
  // Sooner than the 10 s after which Nimis gives up on a backend that won't stop.
  expect(await Promise.race([ended, new Promise((done) => setTimeout(done, 9_000, "still running"))])).toBe(0);
  expect(readPidFile(join(smoke, "run"))).toBeNull();
});
