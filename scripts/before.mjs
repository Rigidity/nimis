import { chromium } from "playwright-core";
const browser = await chromium.launch({ channel: "chrome", headless: true });
for (const theme of ["dark", "light"]) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await page.goto(process.argv[2]); await page.waitForTimeout(1500);
  await page.evaluate(async () => {
    await window.nimis.updateSettings({ voiceModel: "base.en", readAloud: true });
    if (!(await window.nimis.listThreads()).some((t) => t.assistant)) await window.nimis.createAssistant({ folder: await window.nimis.assistantFolder() });
  });
  await page.reload(); await page.waitForTimeout(1500);
  await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
  await page.getByRole("button", { name: /^Assistant/ }).first().click(); await page.waitForTimeout(800);
  await page.locator("form").last().screenshot({ path: `out/before-${theme}-idle.png` });
  await page.close();
}
await browser.close();
