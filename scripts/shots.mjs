import { chromium } from "playwright-core";
const url = process.argv[2];
const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
async function run(width, height, theme, states, prefix) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
  await page.addInitScript(() => {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator(); osc.frequency.value = 220;
    const gain = ctx.createGain(); gain.gain.value = 0.0005;
    osc.connect(gain); osc.start();
    window.__fakeMic = { talk: (s, level = 0.3) => { gain.gain.value = level; setTimeout(() => (gain.gain.value = 0.0005), s * 1000); } };
    navigator.mediaDevices.getUserMedia = async () => { await ctx.resume(); const d = ctx.createMediaStreamDestination(); gain.connect(d); return d.stream; };
  });
  await page.goto(url);
  await page.waitForTimeout(1500);
  if (theme === "light") await page.evaluate(() => document.documentElement.classList.remove("dark"));
  if (theme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
  const assistant = page.getByRole("button", { name: /^Assistant/ }).first();
  if (await assistant.isVisible().catch(() => false)) await assistant.click();
  else await page.getByText("Assistant", { exact: true }).first().click();
  await page.waitForTimeout(800);
  const composer = page.locator("form").last();
  if (states.includes("idle")) await composer.screenshot({ path: `out/${prefix}-idle.png` });
  await page.getByRole("button", { name: "Talk with the assistant" }).click();
  const pill = page.locator("button[aria-live=polite]");
  await pill.filter({ hasText: "Listening" }).waitFor();
  if (states.includes("listening")) await composer.screenshot({ path: `out/${prefix}-listening.png` });
  await page.evaluate(() => window.__fakeMic.talk(1.0));
  await pill.filter({ hasText: "Hearing you" }).waitFor();
  if (states.includes("hearing")) await composer.screenshot({ path: `out/${prefix}-hearing.png` });
  await pill.filter({ hasText: "Speaking" }).waitFor();
  if (states.includes("speaking")) await composer.screenshot({ path: `out/${prefix}-speaking.png` });
  if (states.includes("full")) await page.screenshot({ path: `out/${prefix}-full.png` });
  if (states.includes("waiting")) {
    await page.getByRole("button", { name: "End conversation" }).click();
    await page.getByRole("button", { name: "Talk with the assistant" }).click();
    await pill.filter({ hasText: "Listening" }).waitFor();
    const textarea = page.locator("textarea").first();
    await textarea.fill("tool"); await textarea.press("Enter");
    await pill.filter({ hasText: "Needs you" }).waitFor();
    await composer.screenshot({ path: `out/${prefix}-waiting.png` });
    await page.screenshot({ path: `out/${prefix}-waiting-full.png` });
    await page.getByRole("button", { name: "End conversation" }).click();
    const deny = page.getByRole("button", { name: /^Deny/ }).first();
    if (await deny.isVisible().catch(() => false)) await deny.click();
    await page.waitForTimeout(1000);
    await page.close();
    return;
  }
  await page.getByRole("button", { name: "End conversation" }).click();
  await page.close();
}
await run(1280, 800, "dark", ["idle", "listening", "hearing", "speaking", "full", "waiting"], "mac-dark");
await run(1280, 800, "light", ["listening", "speaking", "waiting"], "mac-light");
await run(390, 844, "dark", ["speaking", "full"], "phone-dark");
await browser.close();
