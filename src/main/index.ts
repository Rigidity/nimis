// The main process: the window, the threads' browser pages, dialogs, system notifications, the Dock
// and the app's lifetime. The backend runs in a utility process of its own (backendProcess.ts), so
// nothing it does can hold up this thread, which also passes input to the window and puts its
// frames on screen. The window talks to the backend over a MessagePort this process hands it, which
// bypasses this thread; the backend asks this process for what needs Electron.

import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, MessageChannelMain, Notification, shell, utilityProcess, type UtilityProcess } from "electron";
import { Rpc } from "@shared/rpc";
import { BROWSER_METHODS, WINDOW_PORT } from "./backendProtocol";
import type { BackendConfig } from "./backendService";
import { ElectronBrowserHost } from "./electronBrowser";
import type { NotificationSpec } from "./notifications";
import { defaultRunRoot, LAUNCH_ENV, launchedFor, removePidFile, writePidFile } from "./relaunch";

// The name Electron's menus show ("About Nimis", "Quit Nimis"). It defaults to package.json's name,
// which also names the data folder, so keep the folder where that name put it.
app.setPath("userData", join(app.getPath("appData"), "nimis"));
app.setName("Nimis");

let mainWindow: BrowserWindow | null = null;
let quitting = false;
/** The backend has stopped its sessions and timers for the quit, so the app may exit. */
let backendStopped = false;
// Threads' browser pages live in the main window, so they're shown and hidden by the renderer.
const browser = new ElectronBrowserHost(
  () => mainWindow,
  (threadId, state) => tellBackend("browserUpdated", threadId, state),
);
const runRoot = defaultRunRoot();
/** How long a new nimis waits for the one it replaces to finish quitting and let go of the lock. */
const LOCK_WAIT_MS = 5_000;
/** How long quitting waits for the backend to stop its sessions before exiting anyway. */
const SHUTDOWN_WAIT_MS = 10_000;
/** The app icon. nimis isn't packaged into an app bundle, so the window and Dock take it from here. */
const iconFile = () => join(app.getAppPath(), "assets/icon-512.png");

// The backend process

let backendProcess: UtilityProcess | null = null;
let backend: Rpc | null = null;
/** Resolves once the backend process has started the backend and can take calls. */
let backendReady: Promise<void> = new Promise(() => {});
/** When the backend process last stopped without being asked to, to give up on one that keeps crashing. */
const crashes: number[] = [];

/** The system notifications on screen, by the id the backend gave them, kept so their handlers stay alive. */
const notifications = new Map<string, Notification>();

function startBackend(): void {
  const child = utilityProcess.fork(join(import.meta.dirname, "backend.js"), [], { serviceName: "nimis backend", stdio: "inherit" });
  backendProcess = child;
  let receive: (message: unknown) => void = () => {};
  child.on("message", (message) => receive(message));
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => (ready = resolve));
  const rpc = new Rpc(
    { send: (m) => child.postMessage(m), listen: (r) => (receive = r) },
    {
      async pickDirectory() {
        const options = { title: "Add a project", buttonLabel: "Add project", properties: ["openDirectory" as const] };
        const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      async openPath(path: string) {
        // Electron reports a failure as the returned message rather than by throwing.
        const error = await shell.openPath(path);
        if (error) throw new Error(`Couldn't open ${path}: ${error}`);
      },
      browser(method: string, args: unknown[]) {
        if (!(BROWSER_METHODS as readonly string[]).includes(method)) throw new Error(`The browser has no ${method}.`);
        return (browser[method as (typeof BROWSER_METHODS)[number]] as (...a: unknown[]) => unknown)(...args);
      },
    },
    (name, args) => {
      switch (name) {
        case "ready":
          ready();
          break;
        case "showNotification":
          showNotification(args[0] as string, args[1] as NotificationSpec);
          break;
        case "closeNotification":
          notifications.get(args[0] as string)?.close();
          notifications.delete(args[0] as string);
          break;
        case "bounce":
          if (process.platform === "darwin") app.dock?.bounce("informational");
          else mainWindow?.flashFrame(true);
          break;
        case "bringToFront":
          showWindow();
          // From a notification, nimis is in another app's way: bring it forward.
          if (process.platform === "darwin") app.focus({ steal: true });
          break;
        case "quit":
          app.quit();
          break;
      }
    },
  );
  backend = rpc;
  const config: BackendConfig = {
    userData: app.getPath("userData"),
    appPath: app.getAppPath(),
    runRoot,
    mainPid: process.pid,
    rendererUrl: process.env.ELECTRON_RENDERER_URL ?? null,
    launchedFor: launchedFor(process.env),
    rendererDir: join(import.meta.dirname, "../renderer"),
  };
  backendReady = started.then(() => rpc.call("start", config)).then(() => sendWindowState());
  backendReady.catch((err: unknown) => console.error(`[nimis] The backend didn't start: ${err instanceof Error ? err.message : String(err)}`));

  child.on("exit", (code) => {
    rpc.close("The nimis backend stopped.");
    if (backendProcess === child) backendProcess = null;
    if (quitting) {
      backendStopped = true;
      return;
    }
    console.error(`[nimis] The backend process stopped (exit code ${code}).`);
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && now - crashes[0]! > 60_000) crashes.shift();
    if (crashes.length > 3) {
      dialog.showErrorBox("nimis stopped", "nimis's backend keeps stopping, so nimis is quitting. Its output is in the terminal or the run folder's launch.log.");
      backendStopped = true;
      app.quit();
      return;
    }
    // A new backend, and a fresh page to talk to it: the old page's port went with the old process.
    // The app had started, so the new backend picks up the threads the crash cut off at once.
    startBackend();
    if (hasStarted) tellBackend("started");
    mainWindow?.webContents.reload();
  });
}

/** Tells the backend something that needs no answer, once it's ready. */
function tellBackend(name: string, ...args: unknown[]): void {
  const rpc = backend;
  void backendReady.then(() => rpc?.call(name, ...args)).catch((err: unknown) => {
    if (!quitting) console.warn(`[nimis] Couldn't tell the backend ${name}: ${err instanceof Error ? err.message : String(err)}`);
  });
}

function sendWindowState(): void {
  tellBackend("windowState", { open: !!mainWindow, focused: !!mainWindow?.isFocused() });
}

function showNotification(id: string, spec: NotificationSpec): void {
  const notification = new Notification({
    title: spec.title,
    // Only macOS shows a subtitle; elsewhere it leads the text.
    ...(process.platform === "darwin" ? { subtitle: spec.subtitle, body: spec.body } : { body: [spec.subtitle, spec.body].filter(Boolean).join("\n") }),
    groupId: spec.threadId,
    // The window plays the chime, if the alertSound setting is on.
    silent: true,
    actions: spec.actions.map((text) => ({ type: "button", text })),
  });
  notification.on("click", () => tellBackend("notificationClicked", id));
  notification.on("action", (e) => tellBackend("notificationAction", id, e.actionIndex));
  notification.show();
  notifications.set(id, notification);
}

// The window

function createWindow(): void {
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
  sendWindowState();
  // A new window doesn't know the threads yet, and until the page has loaded its threads, a thread a
  // notification opens waits (see ThreadOpener).
  tellBackend("windowLoading");
  mainWindow.webContents.on("did-start-loading", () => tellBackend("windowLoading"));
  mainWindow.webContents.once("did-finish-load", started);
  // A page that won't load counts as started too, unless a launcher is waiting to see whether this
  // build works: then it starts the one before it again (see launchWhenExited).
  mainWindow.webContents.on("did-fail-load", (_e, _code, _description, _url, isMainFrame) => {
    if (isMainFrame && !process.env[LAUNCH_ENV.watched]) started();
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
    sendWindowState();
    // Closed before its page loaded: the app got that far, and the threads shouldn't wait for another window.
    started();
    // The pages were in the window; a new window starts without them.
    browser.closeAll();
  });
  mainWindow.on("focus", () => {
    // flashFrame keeps flashing until it's turned off.
    mainWindow?.flashFrame(false);
    sendWindowState();
  });
  mainWindow.on("blur", sendWindowState);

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

// Each page the window loads asks for a port to the backend (see the preload script).
ipcMain.on("nimis:connect", (e) => {
  const sender = e.sender;
  // Only the app's own page: the browser pages have no preload, but they're never given one either way.
  if (sender !== mainWindow?.webContents) return;
  void backendReady.then(() => {
    if (sender.isDestroyed() || !backendProcess) return;
    const { port1, port2 } = new MessageChannelMain();
    backendProcess.postMessage({ kind: WINDOW_PORT }, [port1]);
    sender.postMessage("nimis:port", null, [port2]);
  });
});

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
 * this build (see launchWhenExited) takes as the sign it works, and has the backend resume the threads
 * a quit cut off. Not before, so a build that dies on the way leaves both to the one the launcher
 * starts instead.
 */
function started(): void {
  // Not on the way out (a launcher stopping this build closes its window): that's no start.
  if (hasStarted || !backendProcess || quitting) return;
  hasStarted = true;
  writePidFile(runRoot, { pid: process.pid, dir: app.getAppPath() });
  tellBackend("started");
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
  if (process.platform === "darwin") app.dock?.setIcon(iconFile());
  startBackend();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Quitting waits for the backend to stop its sessions (so running threads resume in the next nimis)
// and take its notifications away, then quits for real.
app.on("before-quit", (e) => {
  if (backendStopped || !backendProcess) return;
  e.preventDefault();
  if (quitting) return;
  quitting = true;
  const child = backendProcess;
  const done = () => {
    if (backendStopped) return;
    backendStopped = true;
    child.kill();
    app.quit();
  };
  const timer = setTimeout(done, SHUTDOWN_WAIT_MS);
  void (backend?.call("shutdown") ?? Promise.resolve())
    .catch((err: unknown) => console.warn(`[nimis] The backend didn't shut down cleanly: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => {
      clearTimeout(timer);
      done();
    });
});
app.on("will-quit", () => removePidFile(runRoot, process.pid));
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
