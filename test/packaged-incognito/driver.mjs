// Imported before the desktop entry point only in the throwaway package.
import { blocked } from "./offline.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { PROVIDERS } from "../../src/shared/providers";

assert(app.isPackaged);
assert(!app.commandLine.hasSwitch("no-sandbox"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND");
app.on("session-created", session => {
  session.webRequest.onBeforeRequest((request, answer) => {
    const cancel = !/^(file|data|blob|about):/.test(request.url);
    answer({ cancel });
    if (cancel) blocked();
  });
});

const state = process.env.NIMIS_SMOKE_DIR;
const profile = join(state, "profile");
const marker = "incognitoPackagedFixture498";
const sessions = () => readdirSync(profile).filter(name => name.startsWith("incognito-"));
async function until(check, name) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(name);
}

// Exercise Chromium's keyboard traversal before the first synthetic send.
async function checkDisclosure(wc, id, field, stops) {
  const evaluate = code => wc.executeJavaScript(code);
  await until(() => evaluate(`!!document.querySelector("${field}") && !document.querySelector("${field}").disabled`), field);
  const copy = await evaluate(`(() => {
    const note = document.getElementById("${id}");
    const region = note.closest("section, [role=region]");
    const panel = note.closest("[role=dialog]") || document.documentElement;
    if (!region.clientHeight || region.scrollTop || region.scrollWidth > region.clientWidth + 1 ||
        panel.scrollWidth > panel.clientWidth + 1) throw Error("Disclosure layout: ${field}");
    document.querySelector("${field}").focus();
    return document.querySelector("${field}").getAttribute("aria-describedby")
      .split(" ").map(key => document.getElementById(key).innerText).join(" ");
  })()`);
  assert.match(copy, /Other threads and paired devices/);
  assert.match(copy, /provider may retain/);
  assert.match(copy, /read and change local files/);
  const press = (keyCode, modifiers = []) => {
    for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode, modifiers });
  };
  const region = `document.getElementById("${id}").closest("section, [role=region]")`;
  for (const selector of stops.slice(0, -1).reverse()) {
    press("Tab", ["shift"]);
    await until(() => evaluate(`document.activeElement.matches("${selector}")`), "Shift+Tab to " + selector);
  }
  press("Tab", ["shift"]);
  await until(() => evaluate(`document.activeElement === ${region}`), "Shift+Tab to disclosure");
  if (await evaluate(`${region}.scrollHeight > ${region}.clientHeight + 1`)) {
    await evaluate(`${region}.scrollTop = 0`);
    // Page through the whole notice in both directions. Allow Chromium
    // to animate each page before checking the focused scroll container.
    for (const key of ["PageDown", "PageUp"]) {
      const edge = key === "PageDown" ? "r.scrollHeight - r.clientHeight" : "0";
      for (let page = 0; page < 10; page++) {
        press(key);
        await delay(400);
        assert(await evaluate(`document.activeElement === ${region}`), "Lost focus on " + field);
        if (await evaluate(`(r => Math.abs(r.scrollTop - (${edge})) <= 1)(${region})`)) break;
        if (page === 9) assert.fail(key + " did not reach disclosure edge for " + field);
      }
    }
    console.log("Disclosure keyboard scrolling verified", field);
  }
  for (const selector of stops) {
    press("Tab");
    await until(() => evaluate(`document.activeElement.matches("${selector}")`), "Tab to " + selector);
  }
  console.log("Disclosure layout and keyboard verified", field);
  return copy;
}

async function run() {
  const [, host] = await once(app, "browser-window-created");
  await once(host.webContents, "did-finish-load");
  assert.equal(app.getPath("userData"), profile);
  const main = code => host.webContents.executeJavaScript(code);
  async function noHistory() {
    assert.deepEqual(await main('window.nimis.searchThreads("' + marker + '")'), []);
    assert(!JSON.stringify(await main("window.nimis.listThreads()")).includes(marker));
  }

  const restart = process.argv.includes("--fixture-restart");
  await noHistory();
  await until(() => !sessions().length, "startup sweep");
  app.focus({ steal: true });
  host.focus();
  await until(() => host.isFocused(), "main window focus");
  // An ordinary close and an abrupt exit must both reset the selected profile.
  const cases = restart ? [["codex", "plain"]] : [["claude", "unlisted"], ["claude", "selected"], ["claude", "plain"], ["codex", "selected"]];
  for (const [provider, mode] of cases) {
    const settings = { providers: ["claude", "codex"], defaultModel: PROVIDERS[provider].defaultModel };
    await main("window.nimis.updateSettings(" + JSON.stringify(settings) + ")");
    app.focus({ steal: true });
    host.focus();
    await until(() => host.isFocused(), "main window focus");
    const created = once(app, "web-contents-created");
    for (const type of ["keyDown", "keyUp"]) {
      host.webContents.sendInputEvent({ type, keyCode: "N", modifiers: ["meta", "shift"] });
    }
    const [, wc] = await Promise.race([
      created,
      delay(10000).then(() => assert.fail("Command-Shift-N didn't open Incognito through the main page")),
    ]);
    await Promise.race([
      once(wc, "did-finish-load"),
      once(wc, "destroyed").then(() => assert.fail("Incognito closed before its page loaded")),
    ]);
    assert.equal(BrowserWindow.getAllWindows().length, 1, "Incognito opens inside the main window");
    const view = host.contentView.children.at(-1);
    assert.equal(view.webContents, wc, "Incognito is the top view of the main window");
    assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: host.getContentSize()[0], height: host.getContentSize()[1] });
    assert(wc.getURL().endsWith("/incognito.html"));
    // The page behind takes no input and doesn't drag the window while Incognito covers it.
    await until(() => main("document.body.inert"), "main page inert");
    assert(!wc.session.isPersistent());
    assert.notEqual(wc.session, host.webContents.session);
    const evaluate = code => wc.executeJavaScript(code);
    const wait = expr => until(() => evaluate(expr), expr);
    await wait('document.activeElement.tagName === "TEXTAREA"');
    assert(await evaluate('typeof window.nimis === "undefined" && typeof window.incognito.send === "function"'));
    assert.equal(await evaluate("localStorage.length"), 0);
    assert.equal(await evaluate('document.querySelectorAll("article").length'), 0);
    const size = host.getSize();
    if (mode === "unlisted") {
      // The smallest main window, with text enlarged, must still scroll the notice.
      const [width, height] = host.getMinimumSize();
      host.setSize(width, height);
      wc.setZoomFactor(1.5);
      await wait(`innerWidth <= ${Math.ceil(width / 1.5)} && innerHeight <= ${Math.ceil(height / 1.5)}`);
      assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: host.getContentSize()[0], height: host.getContentSize()[1] });
      assert(await evaluate('document.querySelector("section").scrollHeight > document.querySelector("section").clientHeight + 1'));
    }
    await until(() => wc.isFocused(), "Incognito focus");
    if (mode === "selected") {
      // Switching away and back must not hand the keyboard to the page behind.
      const other = new BrowserWindow({ width: 320, height: 240 });
      other.focus();
      await until(() => other.isFocused(), "other window focus");
      other.destroy();
      app.focus({ steal: true });
      host.focus();
      await until(() => host.isFocused(), "main window focus again");
      await until(() => wc.isFocused() && !host.webContents.isFocused(), "Incognito focus after switching back");
    }
    const disclosure = await checkDisclosure(wc, "disclosure", "textarea", ["select", "textarea"]);
    assert(disclosure.includes("You can’t reopen it"));
    assert(disclosure.includes(provider === "claude" ? "Anthropic API key" : "OpenAI API key"));
    assert(disclosure.includes("Incognito"));
    assert(disclosure.includes("selected instructions"));
    const options = await evaluate('Array.from(document.querySelectorAll("select option"), o => [o.value, o.text])');
    assert.deepEqual(options.map(([id]) => id).sort(), ["", "default-home", "selected-home"]);
    const labels = Object.fromEntries(options);
    assert.equal(labels[""], "None");
    assert.match(labels["default-home"], /^Assistant \d+ · Writer$/);
    assert.match(labels["selected-home"], /^Assistant \d+ · Editor$/);
    assert(await evaluate('document.querySelector("select").value === "" && !document.querySelector("select").disabled'));
    if (mode === "unlisted") {
      // Attempt an unlisted home through the actual bridge before any successful send.
      assert.equal(await evaluate('window.incognito.send("forbidden", [], "not-a-home")'), null);
      assert(!existsSync(join(state, "provider-started")));
      assert.equal(sessions().length, 0);
      // Command-W closes Incognito. (The synthetic key skips the native menu, so this doesn't prove the menu stays quiet.)
      const closed = once(wc, "destroyed");
      for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "w", modifiers: ["meta"] });
      await closed;
      assert(!host.contentView.children.includes(view));
      assert(!host.isDestroyed() && BrowserWindow.getAllWindows().length === 1, "Command-W closed the main window");
      await until(() => host.webContents.isFocused(), "main window focus after Command-W");
      await until(async () => !await main("document.body.inert"), "main page interactive after Command-W");
      host.setSize(...size);
      console.log("Unlisted home refused before provider startup");
      continue;
    }
    if (mode === "selected") {
      await evaluate(`(() => {
        const picker = document.querySelector("select");
        picker.value = "selected-home";
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
    }
    await evaluate(`(() => {
      localStorage.setItem("fixture", "${marker}");
      const data = new DataTransfer();
      const png = document.createElement("canvas").toDataURL().split(",")[1];
      const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
      data.items.add(new File([bytes], "test.png", { type: "image/png" }));
      document.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: data, bubbles: true, cancelable: true
      }));
    })()`);
    await wait('!!document.querySelector("footer img") && !document.querySelector("textarea").disabled');
    for (const turn of [1, 2]) {
      await wait('document.activeElement.tagName === "TEXTAREA"');
      await wc.insertText(marker + turn);
      assert.equal(await evaluate('document.querySelector("textarea").value'), marker + turn);
      await wait('!document.querySelector("[aria-label=Send]").disabled');
      await evaluate('document.querySelector("[aria-label=Send]").click()');
      await wait('document.querySelectorAll("article").length === ' + turn * 2);
      assert.equal(await evaluate('document.querySelector("article:last-child p").textContent'), marker + provider + " " + mode + " reply " + turn);
      assert(await evaluate('document.querySelector("select").disabled'));
      assert.equal(await evaluate('document.querySelector("select").value'), mode === "selected" ? "selected-home" : "");
    }
    await noHistory();
    assert.equal(sessions().length, 1);
    const dir = join(profile, sessions()[0]);
    assert.equal(readFileSync(join(dir, "prompt"), "utf8"), marker + "2");
    assert(existsSync(join(dir, "attachment.png")));
    console.log(provider, mode, "verified default opt-out, exact instructions and two turns");
    if (!restart && provider === "codex") {
      writeFileSync(join(state, "interrupt"), sessions()[0]);
      process.kill(process.pid, "SIGKILL");
      return;
    }
    const closed = once(wc, "destroyed");
    await evaluate('setTimeout(() => document.querySelector("header button").click())');
    await closed;
    assert(!host.contentView.children.includes(view));
    await until(async () => !await main("document.body.inert"), "main page interactive");
    await until(() => host.webContents.isFocused(), "main window focus after close");
    await until(() => !existsSync(dir), "normal close");
    await noHistory();
    console.log(provider, "packaged shortcut, preload, image, two turns and close passed");
  }
  writeFileSync(join(state, "finished"), "");
  app.quit();
}

setTimeout(() => { console.error("Packaged fixture timeout"); app.exit(1); }, 60000).unref();
run().catch(error => { console.error(error); app.exit(1); });
