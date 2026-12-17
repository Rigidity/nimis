import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BrowserWindow, ipcMain, session } from "electron";
import { incognitoShortcut } from "@shared/incognito";
import type { Rpc } from "@shared/rpc";
import type { InlineUpload } from "@shared/types";

/** Local desktop only. The isolated renderer never gets a normal window port,
 * capture defaults, performance monitor, voice listeners or draft storage. */
export function installIncognitoWindow() {
  let current: BrowserWindow | undefined;
  let owner: Rpc | undefined;
  let cleanup: Promise<unknown> = Promise.resolve();

  function sender(event: Electron.IpcMainInvokeEvent) {
    const wc = current?.webContents;
    return wc && !wc.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame ? wc.id : null;
  }
  ipcMain.handle("incognito:start", async (event) => {
    await cleanup;
    const id = sender(event);
    return id === null ? null : owner?.call("startIncognito", id).catch(() => null);
  });
  ipcMain.handle("incognito:send", (event, text: string, images: InlineUpload[]) => {
    const id = sender(event);
    return id === null ? null : owner?.call("sendIncognito", id, text, images).catch(() => null);
  });

  function open(rpc: Rpc) {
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
    owner = rpc;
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
      const closing = rpc.call("closeIncognito", id).catch(() => console.warn("[nimis] Incognito cleanup failed."));
      cleanup = Promise.all([cleanup, closing]).then(() => {});
      void profile.clearData().catch(() => console.warn("[nimis] Incognito window cleanup failed."));
    });
    void win.loadFile(join(import.meta.dirname, "../renderer/incognito.html")).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  }

  return {
    listen(win: BrowserWindow, backend: () => Rpc | null) {
      win.webContents.on("before-input-event", (event, input) => {
        if (!incognitoShortcut(input, process.platform === "darwin")) return;
        event.preventDefault();
        const rpc = backend();
        if (rpc) open(rpc);
      });
    },
    backendExited(rpc: Rpc) {
      if (owner === rpc) current?.destroy();
    },
  };
}
