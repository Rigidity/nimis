// Runs only inside the offline hosted package, before the Incognito checks.
import assert from "node:assert/strict";
import { PROVIDERS } from "../../src/shared/providers";

export async function checkPrivate(main, until, restart, checkDisclosure) {
  const tag = "privatePackagedFixture782";
  const wait = expr => until(() => main(expr), expr);
  const click = async selector => {
    const element = `document.querySelector(${JSON.stringify(selector)})`;
    await wait(`!!${element} && !${element}.disabled`);
    await main(`${element}.click()`);
  };
  const button = async (label, root = "[data-private-threads]") => {
    const match = `Array.from(document.querySelectorAll('${root} button')).find(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`;
    await wait(`!!${match}`);
    await main(`${match}.click()`);
  };
  const enter = async (selector, value) => {
    await wait(`!!document.querySelector("${selector}") && !document.querySelector("${selector}").disabled`);
    await main(`(() => {
      const field = document.querySelector("${selector}");
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  };
  const close = async () => {
    await click('[data-private-threads] [data-slot="dialog-close"]');
    await wait('!document.querySelector("[data-private-threads]")');
  };
  const text = 'document.querySelector("[data-private-threads]")?.innerText';
  const settings = { providers: ["claude", "codex"], defaultModel: PROVIDERS.claude.defaultModel };
  await main("window.nimis.updateSettings(" + JSON.stringify(settings) + ")");
  await wait('!!document.querySelector("button[aria-label=Settings]")');
  // Both launches already have saved private rows. Ordinary startup must not
  // trip the guard, even while recovering from an interrupted app session.
  assert.match(await main("window.nimis.recordPerfTrace(1)"), /synthetic-trace\.json$/);
  console.log("Ordinary startup trace allowed");
  if (!restart) {
    const newThread = () => main('window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", metaKey: true }))');
    const enterKey = async element => {
      await wait(`!!(${element}) && !(${element}).disabled`);
      await main(`(${element}).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
    };
    const permission = `document.querySelector('[aria-label="Permission mode"]')`;
    const role = { kind: "role", name: "Fixture reader", text: "Compare", projectId: null, workspace: "local",
      permissionMode: "bypassPermissions", model: null, effort: null };
    await main("window.nimis.createTemplate(" + JSON.stringify(role) + ")");
    await newThread();
    const draft = "main textarea[placeholder='Describe the task…']";
    await enter(draft, "ordinary draft");
    await enterKey(`document.querySelector('[aria-label="Start from a template or worker role"]')`);
    await enterKey(`Array.from(document.querySelectorAll('[role=menuitem]')).find(item => item.textContent.includes("Fixture reader"))`);
    await wait(`${permission}?.textContent.includes("Bypass permissions")`);
    await enterKey(permission);
    await enterKey(`Array.from(document.querySelectorAll('[role=option]')).find(item => item.textContent.startsWith("Plan"))`);
    const restoredPlan = `${permission}?.textContent.startsWith("Plan") && document.querySelector("main").innerText.includes("Role · Fixture reader")`;
    await wait(restoredPlan);
    await click('[aria-label="New private thread"]');
    await wait('!!document.getElementById("private-text")');
    assert(!await main('!!document.getElementById("private-assistant-name")'));
    assert.match(await checkDisclosure("#private-text"), /lock button to reopen/);
    await enter("#private-text", tag + "thread");
    await button("Start private thread");
    await wait(`${text}?.includes("${tag}thread reply")`);
    await close();
    assert.equal(await main(`document.querySelector("${draft}").value`), "ordinary draft");

    await click('[aria-label="Settings"]');
    await wait(`!document.querySelector("${draft}")`);
    await newThread();
    await wait(restoredPlan);
    assert.equal(await main(`document.querySelector("${draft}").value`), "ordinary draft");
    await click('[aria-label="Settings"]');
    await button("Assistant", 'nav[aria-label="Settings sections"]');
    await click('[aria-label="New private assistant"]');
    assert.match(await checkDisclosure("#private-assistant-name"), /manual assistant memory/);
    await enter("#private-assistant-name", tag + "name");
    await button("Create private assistant");
    assert.match(await checkDisclosure("#private-text"), /pending send/);
    await button("Edit private memory");
    await wait('document.getElementById("private-memory")?.getAttribute("aria-describedby") === "private-disclosure"');
    await enter("#private-memory", tag + "memory");
    await button("Save memory");
    await enter("#private-text", tag + "assistant");
    assert.match(await main(text), /API charges apply/);
    await button("Send");
    await wait(`${text}?.includes("${tag}assistant reply")`);
    await close();
  } else {
    for (const [title, kind] of [["name", "assistant"], ["thread", "thread"]]) {
      await click('[aria-label="Private threads"]');
      await button(tag + title);
      await wait(`${text}?.includes("${tag}${kind} reply")`);
      await close();
    }
  }
  // Even after close, the packaged main process must remember the private read.
  const denied = await main('window.nimis.recordPerfTrace(1).then(() => "", err => err.message)');
  assert.match(denied, /Performance recording unavailable.*restart Nimis/);
  console.log("Trace blocked after private close");
  assert.deepEqual(await main(`window.nimis.searchThreads("${tag}")`), []);
  for (const method of ["getSettings", "listThreads", "listProjects", "pendingApprovals"]) {
    assert(!JSON.stringify(await main(`window.nimis.${method}()`)).includes(tag));
  }
  assert(!await main(`(document.body.innerText + JSON.stringify(localStorage)).includes("${tag}")`));
  console.log(restart ? "Private histories reopened after interruption" : "Private creation, disclosure and synthetic sends verified");
}
