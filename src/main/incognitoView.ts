import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type BrowserWindow, dialog, ipcMain, nativeTheme, session, WebContentsView } from "electron";
import { incognitoShortcut } from "@shared/incognito";
import type { Rpc } from "@shared/rpc";
import type { InlineUpload } from "@shared/types";

type Connection = { rpc: Rpc; ready: Promise<void> };

/** W, or the key in W's place on a layout without Latin letters, as the default menu's Close matches it. */
const closeKey = (input: { key: string; code: string }) =>
  input.key.toLowerCase() === "w" || (!/^[a-z]$/i.test(input.key) && input.code === "KeyW");

/**
 * Local desktop only. Incognito is a page inside the main window, but in its own WebContentsView:
 * a separate sandboxed renderer on a throwaway in-memory session. It never gets the main window's
 * preload, port, capture defaults, performance monitor, voice listeners or draft storage.
 * `changed` runs whenever it opens or closes.
 */
export function installIncognito(reserved = () => false, changed = () => {}) {
  let current: { view: WebContentsView; close: () => void } | undefined;
  let owner: (Connection & { dispatched: boolean }) | undefined;
  let cleanup: Promise<void> | undefined;
  let tracing = false;
  let cleanupFailed = false;

  function sender(event: Electron.IpcMainInvokeEvent) {
    const wc = current?.view.webContents;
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
  ipcMain.handle("incognito:close", (event) => {
    if (sender(event) !== null) current?.close();
  });

  /** The main window's page asks, for the shortcut or its new thread page's Incognito button. */
  function request(win: BrowserWindow, backend: () => Connection | null) {
    if (tracing || reserved()) {
      void dialog.showMessageBox(win, {
        message: "Incognito didn’t open",
        detail: "Try again after performance recording ends. If recording failed, restart Nimis first.",
      });
      return;
    }
    const connection = backend();
    if (connection) open(win, connection);
  }

  function open(host: BrowserWindow, connection: Connection) {
    if (current) {
      current.view.webContents.focus();
      return;
    }
    if (host.isDestroyed()) return;
    const profile = session.fromPartition(`incognito-ui-${randomUUID()}`, { cache: false });
    if (profile.isPersistent() || profile === session.defaultSession || profile === host.webContents.session) return;
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
    profile.on("will-download", event => event.preventDefault());
    const view = new WebContentsView({
      webPreferences: {
        preload: join(import.meta.dirname, "../preload/incognito.cjs"),
        session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false,
        spellcheck: false, devTools: false,
      },
    });
    view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#0f1115" : "#ffffff");
    const target = { ...connection, dispatched: false };
    const wc = view.webContents;
    const id = wc.id;
    // Cover the whole window, the title bar's inset included, so nothing of the main page shows.
    const fit = () => {
      const [width, height] = host.getContentSize();
      view.setBounds({ x: 0, y: 0, width, height });
    };
    const refocus = () => { if (!wc.isDestroyed()) wc.focus(); };
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      host.off("resize", fit);
      host.off("focus", refocus);
      host.off("closed", close);
      // A main window that's closing is already destroyed.
      if (!host.isDestroyed()) {
        host.contentView.removeChildView(view);
        // Otherwise the window gives the main page focus when it's next focused.
        if (host.isFocused()) host.webContents.focus();
      }
      if (!wc.isDestroyed()) wc.close();
      if (current?.view === view) current = undefined;
      if (owner === target) owner = undefined;
      // A second session can close before the first has finished cleaning up.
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
      changed();
    }
    current = { view, close };
    owner = target;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", event => event.preventDefault());
    wc.once("render-process-gone", () => close());
    wc.once("destroyed", () => close());
    // Without its preload the page can't talk to Nimis, or close itself.
    wc.once("preload-error", () => {
      close();
      if (!host.isDestroyed()) {
        void dialog.showMessageBox(host, { message: "Incognito didn’t open", detail: "It couldn’t connect to Nimis. No message was sent." });
      }
    });
    // Command-W closes Incognito, as it closed its own window, rather than the main window.
    wc.on("before-input-event", (event, input) => {
      const mac = process.platform === "darwin";
      if (input.type !== "keyDown" || !closeKey(input) || input.shift || input.alt || input.meta !== mac || input.control !== !mac) return;
      event.preventDefault();
      close();
    });
    wc.once("did-finish-load", () => {
      // The page gets a new renderer when it loads, so give it the focus the window has.
      if (host.isFocused()) wc.focus();
      // Reload must never reattach a new document to a live conversation.
      wc.once("did-start-loading", () => close());
    });
    host.on("resize", fit);
    // The window gives its main page the keyboard back whenever it regains focus. Not while covered.
    host.on("focus", refocus);
    host.once("closed", close);
    fit();
    // On top of every other view. A thread's browser page always goes in underneath (electronBrowser.ts).
    host.contentView.addChildView(view);
    wc.focus();
    changed();
    void wc.loadFile(join(import.meta.dirname, "../renderer/incognito.html")).catch(() => close());
  }

  const traceBlocked = () => !!(current || cleanup || cleanupFailed || tracing);
  return {
    traceBlocked,
    /** Whether Incognito covers the main window. */
    showing: () => !!current,
    rendererPid() {
      const wc = current?.view.webContents;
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
    listen(win: BrowserWindow) {
      win.webContents.on("before-input-event", (event, input) => {
        // A page covered by Incognito takes no keys, nor do the menu's shortcuts like Command-W through
        // it: should it get the keyboard anyway, the keyboard goes back to Incognito.
        if (current) {
          event.preventDefault();
          current.view.webContents.focus();
          return;
        }
        // The page decides, as for its Incognito button: not while it's listening to the microphone.
        if (!incognitoShortcut(input, process.platform === "darwin")) return;
        event.preventDefault();
        win.webContents.send("nimis:incognito-shortcut");
      });
    },
    request,
    backendExited(rpc: Rpc) {
      if (owner?.rpc === rpc) current?.close();
    },
  };
}
