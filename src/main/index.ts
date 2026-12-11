import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import type { BackendEvent } from "@shared/types";
import { createHandlers } from "./api";
import { Backend } from "./backend";
import { Store } from "./db";
import { defaultRunRoot, Relauncher, removePidFile, writePidFile } from "./relaunch";

let mainWindow: BrowserWindow | null = null;
let backend: Backend;
let store: Store;
const runRoot = defaultRunRoot();

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "nimis",
    titleBarStyle: "hiddenInset",
    backgroundColor: "#0f1115",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindow.on("closed", () => (mainWindow = null));

  // Open external links in the browser, never inside the app window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void mainWindow.loadFile(join(import.meta.dirname, "../renderer/index.html"));
}

function emit(event: BackendEvent): void {
  mainWindow?.webContents.send("nimis:event", event);
}

function registerIpc(): void {
  const relauncher = new Relauncher({
    root: runRoot,
    running: app.getAppPath(),
    databaseVersion: () => store.schemaVersion(),
    emit: (state) => emit({ type: "relaunch-updated", state }),
    quit: () => app.quit(),
  });
  const handlers = createHandlers(backend, {
    async pickDirectory() {
      const result = await dialog.showOpenDialog(mainWindow!, {
        title: "Add a project",
        buttonLabel: "Add project",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async openPath(path) {
      await shell.openPath(path);
    },
    relaunch: {
      info: () => relauncher.info(),
      build: (branch) => relauncher.build(branch),
      relaunch: (confirmed) => relauncher.relaunch(confirmed),
    },
  });
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(`nimis:${name}`, (_e, ...args) => (fn as (...a: unknown[]) => unknown)(...args));
  }
}

// One nimis at a time: two would write the same database. A second one hands over to the first.
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => {
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

// `npm run relaunch` asks nimis to quit this way; quit as from the menu, so threads resume in the next one.
process.on("SIGTERM", () => app.quit());

app.whenReady().then(() => {
  if (!app.hasSingleInstanceLock()) return;
  store = new Store(join(app.getPath("userData"), "nimis.db"));
  writePidFile(runRoot, { pid: process.pid, dir: app.getAppPath() });
  backend = new Backend(store, emit);
  registerIpc();
  createWindow();
  void backend.resumeInterrupted();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => backend?.shutdown());
app.on("will-quit", () => removePidFile(runRoot, process.pid));
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
