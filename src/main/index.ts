import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from "electron";
import type { BackendEvent } from "@shared/types";
import { createHandlers } from "./api";
import { Backend, DEFAULT_SETTINGS } from "./backend";
import { Store } from "./db";
import { ElectronBrowserHost } from "./electronBrowser";
import { Notifier, ThreadOpener, withNotifications } from "./notifications";
import { launch } from "./openIn";
import { defaultRunRoot, LAUNCH_ENV, launchedFor, readDatabaseState, Relauncher, removePidFile, writePidFile } from "./relaunch";
import { WhisperCppSpeech } from "./speech";
import { proxyTo, RemoteAccess, serveStatic, type CallTable } from "./remote";

// The name Electron's menus show ("About Nimis", "Quit Nimis"). It defaults to package.json's name,
// which also names the data folder, so keep the folder where that name put it.
app.setPath("userData", join(app.getPath("appData"), "nimis"));
app.setName("Nimis");

let mainWindow: BrowserWindow | null = null;
let backend: Backend;
let remote: RemoteAccess | null = null;
let quitting = false;
// Threads' browser pages live in the main window, so they're shown and hidden by the renderer.
const browser = new ElectronBrowserHost(
  () => mainWindow,
  (threadId, state) => emit({ type: "browser-updated", threadId, state }),
);
let speech: WhisperCppSpeech | undefined;
const runRoot = defaultRunRoot();
const databaseFile = () => join(app.getPath("userData"), "nimis.db");
/** How long a new nimis waits for the one it replaces to finish quitting and let go of the lock. */
const LOCK_WAIT_MS = 5_000;
/** The app icon. nimis isn't packaged into an app bundle, so the window and Dock take it from here. */
const iconFile = () => join(app.getAppPath(), "assets/icon-512.png");

function createWindow(): void {
  // A new window doesn't know the threads yet, and its page loading starts later (see ThreadOpener).
  opener.loading();
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "Nimis",
    titleBarStyle: "hiddenInset",
    backgroundColor: "#0f1115",
    icon: iconFile(),
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  // Until the page has loaded its threads, a thread a notification opens waits (see ThreadOpener).
  mainWindow.webContents.on("did-start-loading", () => opener.loading());
  mainWindow.webContents.once("did-finish-load", started);
  // A page that won't load counts as started too, unless a launcher is waiting to see whether this
  // build works: then it starts the one before it again (see launchWhenExited).
  mainWindow.webContents.on("did-fail-load", (_e, _code, _description, _url, isMainFrame) => {
    if (isMainFrame && !process.env[LAUNCH_ENV.watched]) started();
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
    // Closed before its page loaded: the app got that far, and the threads shouldn't wait for another window.
    started();
    // The pages were in the window; a new window starts without them.
    browser.closeAll();
  });
  // flashFrame keeps flashing until it's turned off.
  mainWindow.on("focus", () => mainWindow?.flashFrame(false));

  // Open external links in the browser, never inside the app window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void mainWindow.loadFile(join(import.meta.dirname, "../renderer/index.html"));
}

/** Brings the window forward, or opens a new one if it was closed. */
function showWindow(): void {
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Whether nimis is out of the user's sight: it has no window, or its window doesn't have the focus. */
function inBackground(): boolean {
  return !mainWindow || !mainWindow.isFocused();
}

function emit(event: BackendEvent): void {
  mainWindow?.webContents.send("nimis:event", event);
  remote?.broadcast(event);
  if (event.type === "thread-attention") requestAttention();
  notifier.handle(event);
}

/** System notifications for threads that need the user (the alertNotify setting); see notifications.ts. */
const notifier = new Notifier({
  show(spec, handlers) {
    const notification = new Notification({
      title: spec.title,
      // Only macOS shows a subtitle; elsewhere it leads the text.
      ...(process.platform === "darwin" ? { subtitle: spec.subtitle, body: spec.body } : { body: [spec.subtitle, spec.body].filter(Boolean).join("\n") }),
      groupId: spec.threadId,
      // The window plays the chime, if the alertSound setting is on.
      silent: true,
      actions: spec.actions.map((text) => ({ type: "button", text })),
    });
    notification.on("click", () => handlers.click());
    notification.on("action", (e) => handlers.action(e.actionIndex));
    notification.show();
    // The notifier holds on to it until it's closed, which keeps its click and action handlers alive.
    return notification;
  },
  inBackground,
  // The backend can raise alerts while it starts, before it's assigned (DEFAULT_SETTINGS has notifications off).
  settings: () => backend?.getSettings() ?? DEFAULT_SETTINGS,
  thread: (threadId) => backend?.getThread(threadId),
  projectName: (projectId) => backend?.listProjects().find((p) => p.id === projectId)?.name,
  pendingApprovals: () => backend?.pendingApprovals() ?? [],
  resolveApproval: (id, allow) => backend?.resolveApproval(id, allow),
  openThread(threadId) {
    showWindow();
    // From a notification, nimis is in another app's way: bring it forward.
    if (process.platform === "darwin") app.focus({ steal: true });
    opener.open(threadId);
  },
});
/** Shows the thread a clicked notification is about, once the window has loaded. */
const opener = new ThreadOpener((threadId) => emit({ type: "open-thread", threadId }));

/**
 * Bounces the Dock icon once (flashes the taskbar button elsewhere) when a thread needs the user while
 * nimis is in the background. The window plays the sound; this is what reaches someone in another app.
 */
function requestAttention(): void {
  // The backend can raise alerts while it starts, before it's assigned.
  // Without a window there's nothing to flash, and on macOS (as before notifications) no bounce either.
  if (!mainWindow || !inBackground() || !backend?.getSettings().alertBounce) return;
  if (process.platform === "darwin") app.dock?.bounce("informational");
  else mainWindow.flashFrame(true);
}

/** Relaunching nimis, from Settings or a thread's relaunch tool. */
function createRelauncher(): Relauncher {
  return new Relauncher({
    root: runRoot,
    running: app.getAppPath(),
    database: () => readDatabaseState(databaseFile()),
    emit: (state) => emit({ type: "relaunch-updated", state }),
    quit: () => app.quit(),
    launchedFor: launchedFor(process.env),
    // Its UI comes from electron-vite's dev server, which goes when it quits.
    cannotRestart: process.env.ELECTRON_RENDERER_URL ? "nimis is running from `npm run dev`, so it can't start itself again as it is. Restart `npm run dev` instead, or relaunch into a branch." : undefined,
  });
}

function registerIpc(store: Store, relauncher: Relauncher): void {
  // Paired devices get the same UI: from electron-vite's dev server in development, else the built files.
  remote = new RemoteAccess({
    store,
    serveApp: process.env.ELECTRON_RENDERER_URL ? proxyTo(process.env.ELECTRON_RENDERER_URL) : serveStatic(join(import.meta.dirname, "../renderer")),
    onChange: (state) => emit({ type: "remote-access-updated", state }),
  });
  const handlers = withNotifications(createHandlers(backend, {
    async pickDirectory() {
      const result = await dialog.showOpenDialog(mainWindow!, {
        title: "Add a project",
        buttonLabel: "Add project",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async openPath(path) {
      // Electron reports a failure as the returned message rather than by throwing.
      const error = await shell.openPath(path);
      if (error) throw new Error(`Couldn't open ${path}: ${error}`);
    },
    launch,
    relaunch: relauncher,
    speech: speech!,
    remote,
  }), notifier, opener);
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(`nimis:${name}`, (_e, ...args) => (fn as (...a: unknown[]) => unknown)(...args));
  }
  void remote.start(handlers as CallTable);
}

/**
 * One nimis at a time: two would write the same database. The nimis this one replaces (after a
 * relaunch, or electron-vite restarting the app in development) may still be quitting, so wait a
 * little for the lock before handing over to whichever nimis has it.
 */
async function takeSingleInstanceLock(): Promise<boolean> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!app.requestSingleInstanceLock()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return true;
}
const locked = takeSingleInstanceLock();
app.on("second-instance", () => {
  // A nimis on its way out leaves the window to the one replacing it.
  if (quitting) return;
  showWindow();
});

let hasStarted = false;
/**
 * Once the first window's page has loaded: records this app in the pid file, which a launcher starting
 * this build (see launchWhenExited) takes as the sign it works, and resumes the threads a quit cut
 * off. Not before, so a build that dies on the way leaves both to the one the launcher starts instead.
 */
function started(): void {
  // Not on the way out (a launcher stopping this build closes its window): that's no start.
  if (hasStarted || !backend || quitting) return;
  hasStarted = true;
  writePidFile(runRoot, { pid: process.pid, dir: app.getAppPath() });
  void backend.resumeInterrupted();
}

// `npm run relaunch` asks nimis to quit this way; quit as from the menu, so threads resume in the next one.
process.on("SIGTERM", () => app.quit());

app.whenReady().then(async () => {
  if (!(await locked)) {
    app.quit();
    return;
  }
  // A notification left from the last run (one that quit before clearing it, or crashed) does nothing now.
  if (process.platform === "darwin") Notification.removeAll();
  const store = new Store(databaseFile());
  if (process.platform === "darwin") app.dock?.setIcon(iconFile());
  const relauncher = createRelauncher();
  backend = new Backend(store, emit, undefined, undefined, undefined, {
    browser,
    imagesDir: join(app.getPath("userData"), "images"),
    relauncher,
  });
  // Models are downloaded the first time voice input is used; whisper-server starts with the first recording.
  speech = new WhisperCppSpeech({
    modelsDir: join(app.getPath("userData"), "models"),
    emit: (state) => emit({ type: "speech-updated", state }),
  });
  registerIpc(store, relauncher);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => {
  quitting = true;
  notifier.clearAll();
  backend?.shutdown();
  speech?.close();
  void remote?.stop();
});
app.on("will-quit", () => removePidFile(runRoot, process.pid));
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
