import { contextBridge, ipcRenderer } from "electron";
import { Rpc, type RpcMessage } from "@shared/rpc";
import { bindApiCalls } from "@shared/apiCalls";
import type { BackendEvent, NimisApi } from "@shared/types";

// The page talks to the backend process over a MessagePort the main process hands it, so its calls
// and the backend's events skip the main process, whose thread also draws the window (see
// src/main/index.ts). Calls made before the port arrives wait for it.
/** The DOM's MessagePort, which this project's Node-side types don't include. */
type Port = Electron.IpcRendererEvent["ports"][number];
let port: Port | null = null;
const waiting: RpcMessage[] = [];
let receive: (message: unknown) => void = () => {};
const listeners = new Set<(event: BackendEvent) => void>();
const forms = new Map<string, import("@shared/elicitation").Prompt>();
let onForm: ((id: string, prompt?: import("@shared/elicitation").Prompt) => void) | undefined;
function clearForms() {
  for (const id of forms.keys()) onForm?.(id);
  forms.clear();
}
const backend = new Rpc(
  {
    send: (m) => (port ? port.postMessage(m) : waiting.push(m)),
    listen: (r) => (receive = r),
  },
  {},
  (name, args) => {
    if (name === "serverForm") {
      const [id, prompt] = args as [string, import("@shared/elicitation").Prompt?];
      if (prompt) forms.set(id, prompt);
      else forms.delete(id);
      onForm?.(id, prompt);
      return;
    }
    if (name !== "event") return;
    for (const listener of listeners) listener(args[0] as BackendEvent);
  },
);
ipcRenderer.on("nimis:port", (e) => {
  clearForms();
  port = e.ports[0] ?? null;
  if (!port) return;
  const active = port;
  port.onmessage = (m: { data: unknown }) => { if (port === active) receive(m.data); };
  port.onclose = () => { if (port === active) clearForms(); };
  for (const m of waiting.splice(0)) port.postMessage(m);
});
ipcRenderer.send("nimis:connect");

const api: NimisApi = {
  ...bindApiCalls((name, ...args) => backend.call(name, ...args)),
  onEvent(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

contextBridge.exposeInMainWorld("nimis", api);
contextBridge.exposeInMainWorld("onServerForm", (listener: NonNullable<typeof onForm>) => {
  onForm = listener;
  for (const [id, prompt] of forms) listener(id, prompt);
  return () => { onForm = undefined; };
});
contextBridge.exposeInMainWorld("answerServerForm", (id: string, reply: import("@shared/elicitation").Reply) => {
  if (forms.delete(id)) void backend.call("answerServerForm", id, reply).catch(() => {});
});

// A global shortcut can create the window before React mounts.
let openCapture: (() => void) | undefined;
let pendingCapture = false;
ipcRenderer.on("nimis:quick-capture", () => {
  if (openCapture) openCapture();
  else pendingCapture = true;
});
contextBridge.exposeInMainWorld("captureRegistered", () => ipcRenderer.invoke("nimis:capture-registered"));
contextBridge.exposeInMainWorld("onQuickCapture", (open: () => void) => {
  openCapture = open;
  if (pendingCapture) {
    pendingCapture = false;
    open();
  }
  return () => { openCapture = undefined; };
});

// Desktop window only, like the shortcut it stands for. No remote bridge.
contextBridge.exposeInMainWorld("openIncognito", () => ipcRenderer.invoke("nimis:open-incognito"));
// The main process catches Command-Shift-N; the page checks it may open Incognito, as for its button.
// Pressed before React mounts, it waits for the page, like quick capture.
let incognitoShortcut: (() => void) | undefined;
let pendingIncognito = false;
ipcRenderer.on("nimis:incognito-shortcut", () => {
  if (incognitoShortcut) incognitoShortcut();
  else pendingIncognito = true;
});
contextBridge.exposeInMainWorld("onIncognitoShortcut", (open: () => void) => {
  incognitoShortcut = open;
  if (pendingIncognito) {
    pendingIncognito = false;
    open();
  }
  return () => { incognitoShortcut = undefined; };
});
// While Incognito covers the window, the page behind it takes no input, and none of it drags the window.
// Afterwards, what had the focus gets it back.
type Focusable = { focus(): void };
let refocus: Focusable | null = null;
ipcRenderer.on("nimis:incognito-showing", (_e, showing: unknown) => {
  // The preload builds without the DOM types; the page's document is there all the same.
  const { document } = globalThis as unknown as {
    document: {
      documentElement: { toggleAttribute(name: string, on: boolean): void };
      body: { inert: boolean } | null;
      activeElement: Focusable | null;
    };
  };
  const on = showing === true;
  if (on && !refocus) refocus = document.activeElement;
  document.documentElement.toggleAttribute("data-incognito", on);
  if (document.body) document.body.inert = on;
  if (!on) {
    refocus?.focus();
    refocus = null;
  }
});

// Mac desktop only. These actions have no remote bridge.
if (process.platform === "darwin") {
  contextBridge.exposeInMainWorld("viewLocalLink", (url: string) => ipcRenderer.invoke("nimis:view-local-link", url));
  contextBridge.exposeInMainWorld("testWakeAlarm", (start: boolean) => ipcRenderer.invoke("nimis:alarm-test", start));
  contextBridge.exposeInMainWorld("setReadingMusic", (active: boolean) => ipcRenderer.invoke("nimis:reading-music", active));
}
