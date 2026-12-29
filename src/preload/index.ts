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

// main.tsx makes window.nimis from it, which also reaches linked computers. What's exposed here can't be replaced.
contextBridge.exposeInMainWorld("nimisHost", api);
contextBridge.exposeInMainWorld("onServerForm", (listener: NonNullable<typeof onForm>) => {
  onForm = listener;
  for (const [id, prompt] of forms) listener(id, prompt);
  return () => { onForm = undefined; };
});
contextBridge.exposeInMainWorld("answerServerForm", (id: string, reply: import("@shared/elicitation").Reply) => {
  if (forms.delete(id)) void backend.call("answerServerForm", id, reply).catch(() => {});
});

// Desktop only. These actions have no remote bridge.
const mac = process.platform === "darwin";
if (mac || process.platform === "linux") contextBridge.exposeInMainWorld("testWakeAlarm", (start: boolean) => ipcRenderer.invoke("nimis:alarm-test", start));
if (mac) contextBridge.exposeInMainWorld("viewLocalLink", (url: string) => ipcRenderer.invoke("nimis:view-local-link", url));
if (process.platform === "linux") contextBridge.exposeInMainWorld("revealLocalLink", (url: string) => ipcRenderer.invoke("nimis:reveal-local-link", url));
if (mac || process.platform === "linux") contextBridge.exposeInMainWorld("setReadingMusic", (active: boolean) => ipcRenderer.invoke("nimis:reading-music", active));
