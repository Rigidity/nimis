import { waitForEvenAppBridge } from "@evenrealities/even_hub_sdk";
import { connect } from "./plugin";
import { post, questions } from "./request";
import { forget, loadPatterns, savedKey, saveKey, savePatterns } from "./storage";

declare const HUB_ORIGIN: string;
const token = document.querySelector("input")!;
const button = document.querySelector("button")!;
const teach = document.querySelector<HTMLButtonElement>("#teach")!;
const clear = document.querySelector<HTMLButtonElement>("#forget")!;
const show = (text: string) => { document.querySelector("output")!.textContent = text; };
const warn = (text: string) => { document.querySelector("aside")!.textContent = text; };
document.querySelector("strong")!.textContent = HUB_ORIGIN;

async function start() {
  const host = await waitForEvenAppBridge();
  const lifetime = new AbortController();
  let close: (() => Promise<boolean>) | undefined;
  let saving: Promise<boolean> | undefined;
  const patterns = await loadPatterns(host).catch(() => undefined);
  const saved = await savedKey(host, HUB_ORIGIN).catch(() => "");
  clear.hidden = false;
  clear.onclick = () => reset(false);
  teach.onclick = () => reset(true);
  async function reset(keepToken: boolean) {
    button.disabled = clear.disabled = teach.disabled = true;
    lifetime.abort();
    token.value = "";
    const stopping = close?.();
    await saving;
    const cleared = await forget(host, keepToken).catch(() => false);
    const stopped = await stopping;
    if (!cleared) {
      warn(keepToken ? "Could not clear phrases. Tap Teach again to retry." : "Could not forget. Revoke in Nimis and try again.");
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
      return show("error" in check ? check.error : "Check the Nimis address.");
    }
    if (key !== saved && !await saveKey(host, HUB_ORIGIN, key).catch(() => false)) warn("Could not save token for next time.");
    token.value = "";
    document.querySelector("section")!.hidden = true;
    clear.disabled = false;
    show("Connecting to G2. If this stalls, reconnect glasses and reopen in Even Hub.");
    try {
      close = await connect(host, questions(key), show, window, patterns, learned => {
        saving = savePatterns(host, learned).catch(() => false);
        void saving.then(ok => { if (!ok) warn("Could not save phrases for next time."); });
      }, lifetime.signal);
      if (close) teach.hidden = false;
    } catch {
      show("Display unavailable. Reconnect glasses and reopen in Even Hub.");
    }
  }
  button.disabled = false;
  button.onclick = () => open(token.value.trim() || saved);
  if (saved) await open(saved);
  else show("Paste your token and tap Connect.");
}
void start().catch(() => show("Open in Even Hub and connect your glasses."));
