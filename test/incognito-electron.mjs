// Run via incognito-electron.sh. Exercise Incognito over a stand-in main window with a synthetic backend.
// The real main page decides on the shortcut (test/packaged-incognito covers it); this asks directly.
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, nativeTheme } from "electron";
import { PROVIDERS } from "../src/shared/providers";
import { INCOGNITO_ENABLED } from "../src/shared/incognito";
import { processMetrics } from "../src/main/electronMetrics";
import { installIncognito } from "../src/main/incognitoView";

const root = join(import.meta.dirname, "..");
const calls = [];
let provider = "claude";
const rpc = {
  async call(name, id, text, images, assistantId) {
    calls.push({ name, id, text, images, assistantId });
    if (name === "startIncognito") {
      return { provider, model: PROVIDERS[provider].defaultModel, assistants: [{ assistantId: "ordinary", name: "None" }] };
    }
    if (name === "sendIncognito") return text === "fail" ? null : "Synthetic reply <img src=invalid>";
    assert.equal(name, "closeIncognito");
  },
};

async function until(check, message) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(30);
  }
  assert.fail(message);
}

async function capture(wc, name) {
  await delay(150);
  const image = await wc.capturePage();
  assert(!image.isEmpty());
  await writeFile(join(root, "captures", name + ".png"), image.toPNG());
}

async function close(wc) {
  const closed = once(wc, "destroyed");
  // Click after the script returns, so destroying the page can't strand its reply.
  await wc.executeJavaScript("setTimeout(() => document.querySelector('header button').click())");
  await closed;
}

async function run() {
  assert.equal(INCOGNITO_ENABLED, true);
  assert.equal(process.env.HOME, join(root, "home"));
  app.setPath("userData", process.env.HOME);
  await app.whenReady();

  // Check the inherited OS policy without contacting anything outside this fixture.
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const socket = createConnection(listener.address().port, "127.0.0.1");
  await assert.rejects(once(socket, "connect"), { code: "EPERM" });
  listener.close();
  console.log("outbound socket blocked");
  const host = new BrowserWindow({ width: 900, height: 600, title: "Shortcut fixture" });
  await host.loadURL("data:text/plain,Shortcut%20fixture");
  let ready;
  const local = installIncognito();
  const backend = () => ({ rpc, ready });
  for (provider of ["claude", "codex"]) {
    nativeTheme.themeSource = provider === "claude" ? "light" : "dark";
    let release;
    ready = new Promise(resolve => { release = resolve; });
    host.focus();
    await until(() => host.isFocused(), "host focus");
    const created = once(app, "web-contents-created");
    local.request(host, backend);
    const [, wc] = await created;
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    const view = host.contentView.children.at(-1);
    assert.equal(view.webContents, wc);
    const evaluate = code => wc.executeJavaScript(code);
    const wait = expr => until(() => evaluate(expr), expr);
    assert(!wc.session.isPersistent());
    assert.notEqual(wc.session, host.webContents.session);
    await wait('document.querySelector("[role=status]") !== null');
    assert.equal(await evaluate("typeof window.nimis"), "undefined");
    const pid = wc.getOSProcessId();
    assert.equal(local.rendererPid(), pid);
    assert(app.getAppMetrics().some(row => row.pid === pid));
    const visible = processMetrics(host, local.rendererPid());
    assert(visible.some(row => row.pid === host.webContents.getOSProcessId()));
    assert(!visible.some(row => row.pid === pid || row.label.includes("incognito.html")));
    await assert.rejects(local.trace(async () => "unsafe"), /unavailable/);
    assert.equal(await evaluate("localStorage.length"), 0);
    await evaluate("localStorage.setItem('fixture', 'temporary')");
    release();
    await wait('document.activeElement.tagName === "TEXTAREA"');
    assert.equal(await evaluate('document.querySelector("#disclosure").innerText.includes("' +
      (provider === "claude" ? "Anthropic" : "OpenAI") + ' API key")'), true);
    assert.equal(calls.at(-1).name, "startIncognito");
    assert.equal(calls.filter(call => call.id === wc.id).length, 1);
    assert(await evaluate('document.querySelector("select").value === "" && !document.querySelector("select").disabled'));
    await capture(wc, provider);
    if (provider === "claude") {
      await evaluate(`(() => {
        const select = document.querySelector("select");
        select.value = "ordinary";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
    }
    const chosen = provider === "claude" ? "ordinary" : undefined;

    // Use an in-memory image and a synthetic paste event, never the system clipboard.
    const paste = (failure = null) => evaluate(`(() => {
      const failure = ${JSON.stringify(failure)};
      const fail = () => { throw Error("private fixture"); };
      const data = new DataTransfer();
      const canvas = document.createElement("canvas");
      const bytes = Uint8Array.from(atob(canvas.toDataURL().split(",")[1]), c => c.charCodeAt(0));
      data.items.add(new File([failure === "decode" ? "broken" : bytes], "fixture.png", {type: "image/png"}));
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      if (failure === "read") event.clipboardData.files[0].arrayBuffer = fail;
      if (failure === "files") Object.defineProperty(event.clipboardData, "files", { get: fail });
      document.querySelector("textarea").dispatchEvent(event);
      return event.defaultPrevented;
    })()`);
    assert(await paste("read"));
    await wait('document.querySelector("[role=alert]") && !document.querySelector("textarea").disabled');
    assert.equal(await evaluate('document.body.innerText.includes("private fixture")'), false);
    if (provider === "claude") await capture(wc, "read-error");
    await paste();
    await wait('!!document.querySelector("footer img")');
    assert(await paste("files"));
    await wait('document.body.innerText.includes("still attached")');
    assert(await evaluate('!!document.querySelector("footer img") && !document.querySelector("textarea").disabled'));
    assert.equal(await evaluate('document.body.innerText.includes("private fixture")'), false);
    await evaluate('document.querySelector("[aria-label=\\"Remove image\\"]").click()');
    await wait('!document.querySelector("footer img") && document.activeElement.tagName === "TEXTAREA"');
    assert(await paste("decode"));
    await wait('!!document.querySelector("[role=alert]") && !document.querySelector("textarea").disabled');
    assert.equal(await evaluate('!!document.querySelector("footer img")'), false);
    await paste();
    await wait('!!document.querySelector("footer img")');
    const enter = () => {
      for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "Enter" });
    };
    enter();
    await wait('document.querySelectorAll("article").length === 2');
    assert(await evaluate('document.querySelector("select").disabled'));
    assert.equal(calls.at(-1).assistantId, chosen);
    assert.equal(calls.at(-1).images[0].name, "");
    assert.equal(calls.at(-1).text, "");
    await wc.insertText("Follow up");
    enter();
    await wait('document.querySelectorAll("article").length === 4');
    assert.equal(calls.at(-1).text, "Follow up");
    assert.equal(calls.at(-1).assistantId, chosen);
    assert.equal(calls.filter(call => call.id === wc.id && call.name === "sendIncognito").length, 2);
    assert.equal(await evaluate('document.querySelectorAll("article img").length'), 1);
    await wc.insertText("fail");
    enter();
    await wait('!document.querySelector("textarea") && !!document.querySelector("[role=alert]")');
    const id = wc.id;
    await close(wc);
    assert(!host.contentView.children.includes(view));
    assert.equal(calls.at(-1).name, "closeIncognito");
    assert.equal(calls.at(-1).id, id);
    assert.equal(local.rendererPid(), undefined);
    await until(() => local.trace(async () => "done").then(() => true, () => false), "cleanup before diagnostics");
    console.log(provider, "opening, disclosure, clipboard recovery, follow-up and close passed");
  }

  const missing = new BrowserWindow({ width: 660, height: 720 });
  await missing.loadFile(join(root, "renderer/incognito.html"));
  await until(() => missing.webContents.executeJavaScript('!!document.querySelector("[role=alert]")'), "missing preload");
  assert(await missing.webContents.executeJavaScript('!document.querySelector("textarea")'));
  await capture(missing.webContents, "unavailable");
  missing.destroy();
  console.log("missing preload passed");
}

setTimeout(() => { console.error("Fixture timeout"); app.exit(1); }, 30000);
run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
