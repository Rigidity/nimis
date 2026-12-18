import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BrowserWindow, dialog, ipcMain, session } from "electron";
import { incognitoShortcut } from "@shared/incognito";
import type { Rpc } from "@shared/rpc";
import type { InlineUpload } from "@shared/types";

type Connection = { rpc: Rpc; ready: Promise<void> };

/** Local desktop only. The isolated renderer never gets a normal window port,
 * capture defaults, performance monitor, voice listeners or draft storage. */
export function installIncognitoWindow(reserved = () => false) {
  let current: BrowserWindow | undefined;
  let owner: (Connection & { dispatched: boolean }) | undefined;
  let cleanup: Promise<void> | undefined;
  let tracing = false;
  let cleanupFailed = false;

  function sender(event: Electron.IpcMainInvokeEvent) {
    const wc = current?.webContents;
    return wc && !wc.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame ? wc.id : null;
  }
  ipcMain.handle("incognito:start", async (event) => {
    const target = owner;
    const id = sender(event);
    if (id === null || !target) return null;
    try {
      await Promise.all([cleanup, target.ready]);
      if (owner !== target || sender(event) !== id || target.dispatched) return null;
      target.dispatched = true;
      return await target.rpc.call("startIncognito", id);
    } catch {
      return null;
    }
  });
  ipcMain.handle("incognito:send", (event, text: string, images: InlineUpload[], assistantId?: string) => {
    const id = sender(event);
    return id === null || !owner?.dispatched ? null : owner.rpc.call("sendIncognito", id, text, images, assistantId).catch(() => null);
  });

  /** The shortcut, or the Incognito button of the main window's new thread page. */
  function request(win: BrowserWindow, backend: () => Connection | null) {
    if (tracing || reserved()) {
      void dialog.showMessageBox(win, {
        message: "Incognito didn’t open",
        detail: "Try again after performance recording ends. If recording failed, restart Nimis first.",
      });
      return;
    }
    const connection = backend();
    if (connection) open(connection);
  }

  function open(connection: Connection) {
    if (current) {
      if (current.isMinimized()) current.restore();
      current.focus();
      return;
    }
    const profile = session.fromPartition(`incognito-ui-${randomUUID()}`, { cache: false });
    if (profile.isPersistent() || profile === session.defaultSession) return;
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
    profile.on("will-download", event => event.preventDefault());
    const win = new BrowserWindow({
      width: 660, height: 720, minWidth: 440, minHeight: 520, title: "Incognito",
      webPreferences: {
        preload: join(import.meta.dirname, "../preload/incognito.cjs"),
        session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false,
        spellcheck: false, devTools: false,
      },
    });
    current = win;
    const target = { ...connection, dispatched: false };
    owner = target;
    const wc = win.webContents;
    const id = wc.id;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", event => event.preventDefault());
    wc.once("render-process-gone", () => win.destroy());
    // Reload must never reattach a new document to a live conversation.
    wc.once("did-finish-load", () => wc.once("did-start-loading", () => win.destroy()));
    win.once("closed", () => {
      current = undefined;
      owner = undefined;
      // A second window can close before the first has finished cleaning up.
      const pending = Promise.allSettled([
        cleanup, target.dispatched ? target.rpc.call("closeIncognito", id) : undefined, profile.clearData(),
      ]).then(results => {
        if (cleanup === pending) cleanup = undefined;
        if (results.every(result => result.status === "fulfilled")) return;
        // A failed cleanup can leave a writer alive. Keep tracing off until restart.
        cleanupFailed = true;
        console.warn("[nimis] Incognito cleanup failed.");
      });
      cleanup = pending;
    });
    void win.loadFile(join(import.meta.dirname, "../renderer/incognito.html")).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  }

  const traceBlocked = () => !!(current || cleanup || cleanupFailed || tracing);
  return {
    traceBlocked,
    rendererPid() {
      const wc = current?.webContents;
      return wc && !wc.isDestroyed() ? wc.getOSProcessId() : undefined;
    },
    async trace(record: () => Promise<string>) {
      if (traceBlocked()) throw new Error("Performance recording unavailable.");
      tracing = true;
      // A failed recording may still be running. Only unlock on confirmed success.
      const path = await record();
      tracing = false;
      return path;
    },
    listen(win: BrowserWindow, backend: () => Connection | null) {
      win.webContents.on("before-input-event", (event, input) => {
        if (!incognitoShortcut(input, process.platform === "darwin")) return;
        event.preventDefault();
        request(win, backend);
      });
    },
    request,
    backendExited(rpc: Rpc) {
      if (owner?.rpc === rpc) current?.destroy();
    },
  };
}
