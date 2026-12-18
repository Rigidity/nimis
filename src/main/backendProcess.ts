// The backend process's entry point: an Electron utility process the main process starts (see
// index.ts), running backendService.ts. It talks to the main process over the utility process's
// parent port, and to the window over a MessagePort of its own, which the main process hands over
// but which carries the window's calls and events straight here, past the main process's thread.

import { DesktopForms } from "./desktopForms";
import type { BackendEvent, InlineUpload } from "@shared/types";
import { Rpc, type RpcChannel } from "@shared/rpc";
import type { BrowserHost } from "./browser";
import { type BackendConfig, type BackendService, startBackend, type WindowState } from "./backendService";
import { BROWSER_METHODS, WINDOW_PORT } from "./backendProtocol";
import { WakeClient } from "./wakeRpc";
import type { NotificationSpec } from "./notifications";

const parentPort = process.parentPort;
// Ctrl-C on `npm run dev`, or closing its terminal, signals the whole process group, this process
// included. The main process quits on those as from the menu, which asks this process to stop the
// sessions (whose own process groups the signal doesn't reach), so it mustn't die of them first.
for (const signal of ["SIGINT", "SIGHUP"] as const) process.on(signal, () => {});
let receiveFromMain: (message: unknown) => void = () => {};
parentPort.on("message", (e) => {
  if (e.data?.kind === WINDOW_PORT && e.ports[0]) connectWindow(e.ports[0], e.data.forms !== false);
  else receiveFromMain(e.data);
});
const toMain: RpcChannel = { send: (m) => parentPort.postMessage(m), listen: (receive) => (receiveFromMain = receive) };

let service: BackendService | null = null;
const started = () => {
  if (!service) throw new Error("The backend hasn't started yet.");
  return service;
};

const forms = new DesktopForms();
const wakeClient = new WakeClient();
const main = new Rpc(toMain, {
  start(config: BackendConfig) {
    if (service) return;
    service = startBackend(config, {
      elicit: forms.ask,
      wake: (request, accepted) => wakeClient.ring(main, request, accepted),
      approveCalendar: (home, primary, endpoint, account, service) => main.call<boolean>("approveCalendar", home, primary, endpoint, account, service),
      pickDirectory: () => main.call<string | null>("pickDirectory"),
      openPath: (path) => main.call("openPath", path),
      showNotification: (id: string, spec: NotificationSpec) => main.emit("showNotification", id, spec),
      closeNotification: (id: string) => main.emit("closeNotification", id),
      bounce: () => main.emit("bounce"),
      bringToFront: () => main.emit("bringToFront"),
      quit: () => main.emit("quit"),
      perf: () => main.call("perf"),
      privateTrace: step => main.call<void>("privateTrace", step),
      recordTrace: (seconds) => main.call("recordTrace", seconds),
      browser: Object.fromEntries(BROWSER_METHODS.map((method) => [method, (...args: unknown[]) => main.call("browser", method, args)])) as unknown as BrowserHost,
    });
  },
  // Main-process RPC only. Renderer ports receive just service.handlers.
  startIncognito: (id: number) => started().incognito?.start(id) ?? null,
  sendIncognito: (id: number, text: string, images: InlineUpload[], assistantId?: string) => started().incognito?.send(id, text, images, assistantId) ?? null,
  closeIncognito: (id: number) => started().incognito?.close(id),
  windowState: (state: WindowState) => started().windowState(state),
  windowLoading: () => started().windowLoading(),
  notificationDismissed: (id: string) => started().notificationDismissed(id),
  notificationClicked: (id: string) => started().notificationClicked(id),
  notificationAction: (id: string, index: number) => started().notificationAction(id, index),
  browserUpdated: (threadId: string, state: Parameters<BackendService["browserUpdated"]>[1]) => started().browserUpdated(threadId, state),
  started: () => started().started(),
  shutdown: () => service?.shutdown(),
}, wakeClient.event);

/**
 * Answers a window's calls over its port, and sends it every event until it goes. MCP servers' forms
 * go to the main window only (`withForms`): a thread's own window mustn't take them over.
 */
function connectWindow(port: Electron.MessagePortMain, withForms: boolean): void {
  let receive: (message: unknown) => void = () => {};
  const desktop = withForms
    ? forms.attach((id, prompt) => window.emit("serverForm", id, prompt))
    : { answer: () => {}, close: () => {} };
  const window = new Rpc({ send: (m) => port.postMessage(m), listen: (r) => (receive = r) }, {
    ...started().handlers, answerServerForm: desktop.answer,
  });
  port.on("message", (e) => receive(e.data));
  const stop = started().addWindow((event: BackendEvent) => window.emit("event", event));
  port.on("close", () => {
    desktop.close();
    stop();
    window.close("The window has gone.");
  });
  port.start();
}

// The main process waits for this before starting the backend, so its calls never arrive early.
main.emit("ready");
