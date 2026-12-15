import { chromium } from "playwright-core";
const url = process.argv[2];
const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.addInitScript(() => {
  const ctx = new AudioContext(); const osc = ctx.createOscillator(); osc.frequency.value = 220;
  const gain = ctx.createGain(); gain.gain.value = 0.0005; osc.connect(gain); osc.start();
  window.__streams = [];
  window.__fakeMic = { talk: (s, level = 0.3) => { gain.gain.value = level; setTimeout(() => (gain.gain.value = 0.0005), s * 1000); } };
  window.__readings = [];
  const wrap = () => { if (!window.nimis || window.nimis.__wrapped) return; const real = window.nimis.readAloud.bind(window.nimis); window.nimis.readAloud = (t, v, r) => { window.__readings.push(r); return real(t, v, r); }; window.nimis.__wrapped = true; };
  setInterval(wrap, 50);
  navigator.mediaDevices.getUserMedia = async () => { if (window.__denyMic) throw new DOMException("no", "NotAllowedError"); await ctx.resume(); const d = ctx.createMediaStreamDestination(); gain.connect(d); window.__streams.push(d.stream); return d.stream; };
});
await page.goto(url); await page.waitForTimeout(1500);
await page.evaluate(() => window.nimis.updateSettings({ voiceModel: "base.en", readAloud: true }));
const st = () => page.evaluate(() => document.querySelector("button[aria-live=polite]")?.textContent ?? "off");
const toasts = () => page.evaluate(() => [...document.querySelectorAll("[data-sonner-toast]")].map((t) => t.textContent));
const waitFor = async (want, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if ((await st()) === want) return true; await page.waitForTimeout(50); } return false; };
let failures = 0;
const log = (k, v, want) => {
  const ok = want === undefined || JSON.stringify(v) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(ok ? "ok  " : "FAIL", k.padEnd(52), JSON.stringify(v), ok ? "" : `(expected ${JSON.stringify(want)})`);
};
const talkButton = () => page.evaluate(() => document.querySelector('[aria-label="Talk with the assistant"]')?.click());
const endButton = () => page.evaluate(() => document.querySelector('[aria-label="End conversation"]')?.click());
const tracks = () => page.evaluate(() => window.__streams.flatMap((s) => s.getAudioTracks().map((t) => t.readyState)));
await page.getByRole("button", { name: /^Assistant/ }).first().click(); await page.waitForTimeout(800);
const textarea = page.locator("textarea").first();
const send = async (text) => { await textarea.fill(text); await textarea.press("Enter"); await page.waitForTimeout(700); };
const hint = () => page.evaluate(() => document.body.textContent.includes("again to stop"));

// 1. Escape never arms "stop this turn" during a conversation.
await send("slow");
await textarea.focus(); await page.keyboard.press("Escape"); await page.waitForTimeout(150);
log("control: busy + composer + Esc -> stop hint", await hint(), true);
await page.waitForTimeout(9000);
await talkButton(); await waitFor("Listening");
await send("slow");
log("busy turn -> Thinking", await st(), "Thinking");
await textarea.focus(); await page.keyboard.press("Escape"); await page.waitForTimeout(150);
log("conv: Esc while not speaking -> off, no hint", [await st(), await hint()], ["off",false]);
await page.waitForTimeout(9000);
await talkButton(); await waitFor("Listening");
await page.evaluate(() => window.__fakeMic.talk(1.0));
log("speaks reply", await waitFor("Speaking"), true);
await page.keyboard.press("Escape"); await page.waitForTimeout(200);
log("Esc while speaking -> stops speaking, stays on", await st(), "Listening");
await endButton(); await page.waitForTimeout(200);
log("End -> Dictate back, tracks ended", [await page.getByRole("button", { name: "Dictate" }).isVisible(), (await tracks()).every((t) => t === "ended")], [true, true]);

// 1b. Dictate is hidden during a conversation; a dictation already recording is dropped when one starts.
await page.evaluate(() => document.querySelector('[aria-label="Dictate"]')?.click());
await page.waitForTimeout(800);
const dictating = await page.evaluate(() => !!document.querySelector('[aria-label="Stop recording and transcribe"]'));
await talkButton(); await waitFor("Listening");
log("dictation recording, then talk -> Dictate hidden, its track ended", [dictating, await page.evaluate(() => !document.querySelector('[aria-label="Dictate"],[aria-label="Stop recording and transcribe"]')), (await tracks()).slice(0, -1).every((t) => t === "ended")], [true,true,true]);
// Escape in another text field (the sidebar search) is that field's, not the conversation's.
await page.getByPlaceholder("Search threads").focus(); await page.keyboard.press("Escape"); await page.waitForTimeout(200);
log("Esc in search field -> conversation still on", await st(), "Listening");
await endButton(); await page.waitForTimeout(200);

// 2. Escape in a menu closes the menu, not the conversation.
await talkButton(); await waitFor("Listening");
await page.getByLabel("Permission mode").first().click(); await page.waitForTimeout(200);
await page.keyboard.press("Escape"); await page.waitForTimeout(200);
log("Esc in open menu -> menu closed, still on", [await page.evaluate(() => !document.querySelector("[role=menu],[role=listbox]")), await st()], [true,"Listening"]);
await endButton();

// 3. Needs you: an approval while in a conversation.
await talkButton(); await waitFor("Listening");
await send("tool");
log("approval -> Needs you", await waitFor("Needs you", 8000), true);
await page.screenshot({ path: "out/mac-dark-waiting-full.png" });
await page.locator("form").last().screenshot({ path: "out/mac-dark-waiting.png" });
await endButton();
await page.waitForTimeout(300);
const deny = page.getByRole("button", { name: /^Deny/ }).first();
if (await deny.isVisible().catch(() => false)) await deny.click();
await page.waitForTimeout(1500);

// 4. Leaving the thread ends the conversation and lets go of the microphone.
await talkButton(); await waitFor("Listening");
await page.getByRole("button", { name: "New thread" }).first().click(); await page.waitForTimeout(500);
await page.getByRole("button", { name: /^Assistant/ }).first().click(); await page.waitForTimeout(500);
log("leave thread -> off, tracks ended", [await st(), (await tracks()).every((t) => t === "ended")], ["off",true]);

// 5. Auto-read leaves the conversation's thread alone (the player reads its prefs once, at load).
await page.evaluate(() => localStorage.setItem("nimis.readAloud", JSON.stringify({ voice: "af_heart", rate: 1, autoRead: true })));
await page.reload(); await page.waitForTimeout(1500);
await page.getByRole("button", { name: /^Assistant/ }).first().click(); await page.waitForTimeout(800);
log("control: auto-read reads a reply without a conversation", await (async () => { await send("hello"); for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!document.querySelector('[aria-label="Stop reading"]'))) return true; await page.waitForTimeout(100); } return false; })(), true);
await page.evaluate(() => document.querySelector('[aria-label="Stop reading"]')?.click());
await talkButton(); await waitFor("Listening");
await page.evaluate(() => window.__fakeMic.talk(1.0));
await waitFor("Speaking"); await page.waitForTimeout(1500);
log("no Read aloud bar during conversation", await page.evaluate(() => !document.querySelector('[aria-label="Stop reading"]')), true);
await endButton();

// 5b. Each conversation's readings are its own (same page part, new conversation number).
await page.evaluate(() => (window.__readings = []));
for (let i = 0; i < 2; i++) {
  await talkButton(); await waitFor("Listening");
  await page.evaluate(() => window.__fakeMic.talk(1.0));
  await waitFor("Speaking");
  await endButton(); await page.waitForTimeout(300);
}
log("two conversations -> different reading ids, same page", await page.evaluate(() => { const ids = [...new Set(window.__readings)]; return [ids.length >= 2, new Set(ids.map((r) => r.split("/")[0])).size === 1]; }), [true, true]);

// 6. Read aloud off: toast, never speaks.
await page.evaluate(() => window.nimis.updateSettings({ readAloud: false })); await page.waitForTimeout(300);
await talkButton(); await waitFor("Listening");
log("toast when Read aloud is off", (await toasts()).some((t) => t.includes("Read aloud is off")), true);
await page.evaluate(() => window.__fakeMic.talk(1.0));
const seen = new Set(); const end = Date.now() + 5000;
while (Date.now() < end) { seen.add(await st()); await page.waitForTimeout(50); }
log("Read aloud off -> never Speaking", seen.has("Speaking"), false);
await endButton();
await page.evaluate(() => window.nimis.updateSettings({ readAloud: true }));

// 7. Microphone taken away (mute, ended) or refused.
for (const [ev, text] of [["mute", "taken away"], ["ended", "microphone stopped"]]) {
  await talkButton(); await waitFor("Listening");
  await page.evaluate((ev) => window.__streams.at(-1).getAudioTracks()[0].dispatchEvent(new Event(ev)), ev);
  await page.waitForTimeout(300);
  log(`track ${ev} -> off with message`, [await st(), (await toasts()).some((t) => t.includes(text))], ["off", true]);
}
await page.evaluate(() => (window.__denyMic = true));
await talkButton(); await page.waitForTimeout(800);
log("mic refused -> off with message", [await st(), (await toasts()).some((t) => t.includes("allowed to use the microphone"))], ["off",true]);
await page.evaluate(() => (window.__denyMic = false));
log("page errors", errors, []);
await browser.close();
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
