// Opens the app in headless Chrome, from a fake sandbox of its own, to check what only a browser lays out.
// Skipped where Chrome isn't installed, except in CI, whose macOS and Linux machines have it.

import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { connectPage } from "./devtools";

const checkout = resolve(import.meta.dirname, "../..");
const chrome = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find((path) => existsSync(path));
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Starts a process that's stopped, and waited for, when the test ends. */
function start(command: string, args: string[], stdio: StdioOptions): ChildProcess {
  const child = spawn(command, args, { cwd: checkout, stdio });
  const exited = new Promise((done) => child.once("exit", done).once("error", done));
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  return child;
}

it.skipIf(!chrome && process.env.GITHUB_ACTIONS !== "true")("keeps the window and its background still on every page", { timeout: 120_000 }, async () => {
  if (!chrome) throw new Error("Chrome isn't installed.");
  const sandbox = start(process.execPath, ["--import", "tsx", "src/sandbox/server.ts", "--fake", "--dir", mkdtempSync(join(tmpdir(), "nimis-layout-"))], ["ignore", "pipe", "inherit"]);
  let output = "";
  sandbox.stdout!.on("data", (data) => (output += data));
  const url = await vi.waitFor(() => /http:\/\/127\.0\.0\.1:\d+/.exec(output)![0], { timeout: 60_000, interval: 100 });

  const profile = mkdtempSync(join(tmpdir(), "nimis-chrome-"));
  start(chrome, ["--headless=new", "--remote-debugging-port=0", "--no-first-run", "--use-mock-keychain", "--window-size=1200,700", `--user-data-dir=${profile}`, url], "ignore");
  const port = await vi.waitFor(() => readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0], { timeout: 30_000, interval: 100 });
  const target = await vi.waitFor(async () => {
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
    return targets.find((target) => target.type === "page" && target.url.startsWith(url))!.webSocketDebuggerUrl;
  }, { timeout: 30_000, interval: 100 });
  const { evaluate, close } = await connectPage(target);
  onTestFinished(close);

  const sections = `document.querySelectorAll('nav[aria-label="Settings sections"] button')`;
  /** Clicks the first button with this name, once it's there. */
  const click = (name: string) => vi.waitFor(async () => expect(await evaluate(`(() => {
    const button = [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent).trim().startsWith(${JSON.stringify(name)}));
    button?.click();
    return !!button;
  })()`)).toBe(true), { timeout: 30_000, interval: 100 });
  /** Tries to scroll everything around the page's own lists, then says what moved and where the image is. */
  const layout = () => evaluate(`(async () => {
    const frames = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    await frames();
    const around = [];
    for (let el = document.querySelector("main"); el; el = el.parentElement) around.push(el);
    for (const el of around) el.scrollTop = 1e6;
    await frames();
    const image = getComputedStyle(document.body, "::before");
    const state = {
      scrolled: around.filter((el) => el.scrollTop).map((el) => el.tagName),
      app: document.getElementById("root").getBoundingClientRect().toJSON(),
      image: [image.position, image.width, image.height, image.backgroundSize, image.backgroundPosition],
    };
    for (const el of around) el.scrollTop = 0;
    return state;
  })()`);

  await click("New thread without a project");
  await evaluate(`window.nimis.setThemeImage("dark", "${PIXEL}")`);
  await vi.waitFor(async () => expect(await evaluate("'themeImage' in document.documentElement.dataset")).toBe(true), { timeout: 10_000, interval: 100 });
  const still = await layout();
  expect(still).toMatchObject({ scrolled: [], app: { top: 0 }, image: ["fixed", `${await evaluate("innerWidth")}px`, `${await evaluate("innerHeight")}px`, "cover", expect.any(String)] });

  await click("Settings");
  const count = await vi.waitFor(async () => {
    const found = await evaluate<number>(`${sections}.length`);
    expect(found).toBeGreaterThan(5);
    return found;
  });
  for (let i = 0; i < count; i++) {
    const name = await evaluate<string>(`(() => { const button = ${sections}[${i}]; button.click(); return button.textContent; })()`);
    expect(await layout(), name).toEqual(still);
  }
  for (const name of ["Schedules", "Dashboard"]) {
    await click(name);
    expect(await layout(), name).toEqual(still);
  }
});
