import { waitForEvenAppBridge } from "@evenrealities/even_hub_sdk";
import { connect } from "./plugin";
import { post, questions } from "./request";
import { forget, loadPatterns, savedKey, saveKey, savePatterns } from "./storage";

declare const HUB_ORIGIN: string;
declare const HUB_WEB: boolean;
const token = document.querySelector("input")!;
const button = document.querySelector("button")!;
const teach = document.querySelector<HTMLButtonElement>("#teach")!;
const clear = document.querySelector<HTMLButtonElement>("#forget")!;
const meter = document.querySelector("meter")!;
let last = 0, peak = 0;
function level(value: number) {
  peak = Math.max(peak, value);
  if (Date.now() - last < 140) return;
  meter.value = Math.max(0, 70 + 20 * Math.log10(Math.max(peak, 0.00001)));
  last = Date.now();
  peak = 0;
}
const show = (text: string) => {
  document.querySelector("output")!.textContent = text;
  meter.hidden = !text.startsWith("Waiting") || !text.includes("Teach ");
  if (meter.hidden) peak = meter.value = 0;
};
const warn = (text: string) => { document.querySelector("aside")!.textContent = text; };
document.querySelector("strong")!.textContent = HUB_ORIGIN;

async function start() {
  if (HUB_WEB && location.protocol !== "https:") return show("Scan this computer’s HTTPS code in Even Hub.");
  const host = await waitForEvenAppBridge();
  // Prototype pages may share an Even app identity. Use web storage isolated
  // to this HTTPS origin, never the host-wide store used by an installed app.
  const storage = HUB_WEB ? {
    async getLocalStorage(key: string) { return localStorage.getItem(key) ?? ""; },
    async setLocalStorage(key: string, value: string) {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
      return true;
    },
  } : host;
  const lifetime = new AbortController();
  let close: (() => Promise<boolean>) | undefined;
  let saving: Promise<boolean> | undefined;
  let unreadable = false;
  const patterns = await loadPatterns(storage).catch(() => { unreadable = true; return undefined; });
  const saved = await savedKey(storage, HUB_ORIGIN).catch(() => { unreadable = true; return ""; });
  clear.hidden = saved === undefined && !patterns && !unreadable;
  clear.onclick = () => reset(false);
  teach.onclick = () => reset(true);
  async function reset(keepToken: boolean) {
    button.disabled = clear.disabled = teach.disabled = true;
    lifetime.abort();
    token.value = "";
    const stopping = close?.();
    await saving;
    const cleared = await forget(storage, keepToken).catch(() => false);
    const stopped = await stopping;
    if (!cleared) {
      warn(keepToken ? `Could not clear phrases. Tap ${teach.textContent} to retry.` : "Could not forget. Revoke in Nimis and try again.");
      if (keepToken) teach.disabled = false;
      clear.disabled = false;
    } else if (stopped === false) {
      warn("Mic stop unconfirmed. Exit the plugin.");
    } else location.reload();
  }

  async function open(key: string) {
    if (!/^[\w-]{43}$/.test(key)) return show("Paste your Even Hub token from Nimis → Settings → Devices → Even Hub.");
    button.disabled = clear.disabled = true;
    show("Checking Nimis...");
    const check = await post(key, new Float32Array(), false, new AbortController().signal);
    if (!("ready" in check)) {
      button.disabled = clear.disabled = false;
      const error = "error" in check ? check.error : "Check the Nimis address.";
      return show(saved && key === saved && !error.includes("Paste new") ? error + "\nLeave the field empty and tap Connect to retry the saved token." : error);
    }
    if (key !== saved && !await saveKey(storage, HUB_ORIGIN, key).catch(() => false)) warn("Could not save token for next time.");
    token.value = "";
    document.querySelector("section")!.hidden = true;
    clear.hidden = false;
    clear.disabled = false;
    teach.textContent = patterns ? "Teach again" : "Restart teaching";
    show("Connecting to G2. If this stalls, reconnect glasses and reopen in Even Hub.");
    try {
      close = await connect(host, questions(key), show, window, patterns, learned => {
        teach.textContent = "Teach again";
        saving = savePatterns(storage, learned).catch(() => false);
        void saving.then(ok => { if (!ok) warn("Could not save phrases for next time."); });
      }, lifetime.signal, level);
      if (close) teach.hidden = false;
    } catch {
      show("Display unavailable. Quit Even, reconnect the glasses and reopen the plugin.");
    }
  }
  document.querySelector("section")!.hidden = false;
  button.disabled = false;
  button.onclick = () => open(token.value.trim() || saved || "");
  if (saved) await open(saved);
  else show("Paste your token and tap Connect.");
}
void start().catch(() => show("Open in Even Hub and connect your glasses."));
