import { app, globalShortcut, ipcMain, type WebContents } from "electron";

/** Bring forward the ordinary window. A newly created window needs its preload first. */
export function installCaptureShortcut(show: () => WebContents | undefined) {
  const shortcut = "CommandOrControl+Shift+J";
  const registered = globalShortcut.register(shortcut, () => {
    const page = show();
    if (!page) return;
    const open = () => { if (!page.isDestroyed()) page.send("nimis:quick-capture"); };
    if (page.isLoadingMainFrame()) page.once("did-finish-load", open);
    else open();
  });
  ipcMain.handle("nimis:capture-registered", () => registered);
  if (registered) app.once("will-quit", () => globalShortcut.unregister(shortcut));
}
