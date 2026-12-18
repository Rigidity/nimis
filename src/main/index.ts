// The main process: the window, the threads' browser pages, dialogs, system notifications, the Dock
// and the app's lifetime. The backend runs in a utility process of its own (backendProcess.ts), so
// nothing it does can hold up this thread, which also passes input to the window and puts its
// frames on screen. The window talks to the backend over a MessagePort this process hands it, which
// bypasses this thread; the backend asks this process for what needs Electron.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, contentTracing, dialog, ipcMain, MessageChannelMain, Notification, shell, utilityProcess, type UtilityProcess } from "electron";
import { processMetrics } from "./electronMetrics";
import { Rpc } from "@shared/rpc";
import { BROWSER_METHODS, WINDOW_PORT } from "./backendProtocol";
import type { BackendConfig } from "./backendService";
import { ringOnMac } from "./wakeRpc";
import { wakeAlarm } from "./electronWake";
import type { WakeRequest } from "./wake";
import { INCOGNITO_ENABLED } from "@shared/incognito";
import { installCaptureShortcut } from "./captureShortcut";
import { installIncognitoWindow } from "./incognitoWindow";
import { ElectronBrowserHost } from "./electronBrowser";
import { ReadAloudMusic } from "./readAloudMusic";
import { externalLinkAllowed, localLinkSender, viewLocalLink } from "./localLink";
import { PrivateTraceGuard, type TraceStep } from "./privateTrace";
import { LoopSampler, startCpuProfile } from "./perf";
import type { NotificationSpec } from "./notifications";
import { defaultRunRoot, LAUNCH_ENV, launchedFor, removePidFile, writePidFile } from "./relaunch";

// The name Electron's menus show ("About Nimis", "Quit Nimis"). It defaults to package.json's name,
// which also names the data folder, so keep the folder where that name put it.
const smoke = process.env.NIMIS_SMOKE_DIR;
app.setPath("userData", smoke ? join(smoke, "profile") : join(app.getPath("appData"), "nimis"));
if (smoke) {
  app.setPath("sessionData", app.getPath("userData"));
  process.env.NIMIS_RUN_DIR = join(smoke, "run");
}
const installedMac = app.isPackaged && process.platform === "darwin";
if (installedMac) {
  // The updater already waits for exit. A Finder duplicate must leave before
  // shell startup, app.whenReady and any window or shutdown handlers.
  if (!app.requestSingleInstanceLock()) process.exit(0);
  delete process.env.ELECTRON_RENDERER_URL;
  // LaunchServices supplies a minimal PATH. Import only PATH, never shell output or secrets.
  try {
    const output = execFileSync(process.env.SHELL || "/bin/zsh", ["-ilc", 'printf "\\0%s\\0" "$PATH"'], {
      encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"],
    });
    const path = output.split("\0")[1];
    if (path) process.env.PATH = path;
  } catch {
    process.env.PATH += ":/opt/homebrew/bin:/usr/local/bin";
  }
}
app.setName("Nimis");

let mainWindow: BrowserWindow | null = null;
/** Threads open in windows of their own (see openThreadWindow), by thread. */
const threadWindows = new Map<string, BrowserWindow>();
let quitting = false;
/** The backend has stopped its sessions and timers for the quit, so the app may exit. */
let backendStopped = false;
// Threads' browser pages live in the window showing the thread: its own window while it has one,
// else the main window. That window's renderer shows and hides them.
const browser = new ElectronBrowserHost(
  (threadId) => threadWindows.get(threadId) ?? mainWindow,
  (threadId, state) => tellBackend("browserUpdated", threadId, state),
);
// Only use the bundled local renderer. A dev server can leave stale files in out/.
const privateTrace = new PrivateTraceGuard();
const incognito = INCOGNITO_ENABLED && !process.env.ELECTRON_RENDERER_URL ? installIncognitoWindow(() => privateTrace.recording) : undefined;
const runRoot = defaultRunRoot();
/** How long a new nimis waits for the one it replaces to finish quitting and let go of the lock. */
const LOCK_WAIT_MS = 5_000;
/**
 * How long quitting waits for the backend to stop its sessions before exiting anyway. Stopping them
 * takes up to about six seconds (see Backend.stopSessions); whatever is still running past this is
 * stopped by the next start (see SessionProcesses.sweep).
 */
const SHUTDOWN_WAIT_MS = 10_000;
/** The app icon. Used by the window and by the development Dock icon. */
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
  const child = utilityProcess.fork(join(import.meta.dirname, "backend.js"), [], { serviceName: "Nimis backend", stdio: "inherit" });
  backendProcess = child;
  let receive: (message: unknown) => void = () => {};
  child.on("message", (message) => receive(message));
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => (ready = resolve));
  const rpc = new Rpc(
    { send: (m) => child.postMessage(m), listen: (r) => (receive = r) },
    {
      wake(request: WakeRequest, id: number) {
        if (quitting || process.platform !== "darwin") return "alarm unavailable";
        return ringOnMac(rpc, wakeAlarm, request, id);
      },
      async approveCalendar(home: string, primary: string, endpoint: string, account: string, service: string) {
        if (!mainWindow || mainWindow.isDestroyed() || quitting) return false;
        const result = await dialog.showMessageBox(mainWindow, {
          type: "question", buttons: ["Cancel", "Connect"], defaultId: 0, cancelId: 0,
          message: "Send the account token to this " + service + " MCP server?",
          detail: [
            endpoint, "Account " + account, "Assistant home " + home, "Primary thread " + primary,
            service === "calendar" ? "The server must confirm this account via account_info." : "This label is local. The token must identify a single account on this server.",
            "All ordinary local sessions, including delegated workers, can use this connection until disconnected.",
          ].join("\n"),
        });
        return result.response === 1;
      },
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
      perf() {
        return { main: mainLoop.sample(), processes: processMetrics(mainWindow, incognito?.rendererPid()) };
      },
      privateTrace(step: TraceStep) {
        privateTrace.step(step, incognito?.traceBlocked());
      },
      recordTrace(seconds: number) {
        return incognito ? incognito.trace(() => recordTrace(seconds)) : recordTrace(seconds);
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
    receive = () => {};
    rpc.close("The Nimis backend stopped.");
    incognito?.backendExited(rpc);
    browser.closeTemporaryPages();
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
      dialog.showErrorBox("Nimis stopped", "Nimis's backend keeps stopping, so Nimis is quitting. Its output is in the terminal or the run folder's launch.log.");
      backendStopped = true;
      app.quit();
      return;
    }
    // A new backend, and a fresh page to talk to it: the old page's port went with the old process.
    // The app had started, so the new backend picks up the threads the crash cut off at once.
    startBackend();
    if (hasStarted) tellBackend("started");
    mainWindow?.webContents.reload();
    for (const win of threadWindows.values()) win.webContents.reload();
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
  const focused = !!mainWindow?.isFocused() || [...threadWindows.values()].some((win) => win.isFocused());
  tellBackend("windowState", { open: !!mainWindow, focused });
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
  notification.on("close", () => {
    if (notifications.delete(id)) tellBackend("notificationDismissed", id);
  });
  notification.show();
  notifications.set(id, notification);
}

// The window

// Like the alarm test, this capability stays out of backend RPC and HTTP.
ipcMain.handle("nimis:view-local-link", (event, url: unknown) => {
  const win = appWindow(event.sender);
  if (!win || quitting || !localLinkSender(process.platform, win.webContents, event)) {
    throw new Error("Local links require the Mac desktop window.");
  }
  return viewLocalLink(url, {
    preview: (path) => win.previewFile(path),
    reveal: (path) => shell.showItemInFolder(path),
  });
});

// Preview is available only to the desktop settings window. No remote or MCP route.
ipcMain.handle("nimis:alarm-test", (event, start: boolean) => {
  if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame || quitting || process.platform !== "darwin") {
    throw new Error("Alarm tests require the Mac desktop window.");
  }
  if (start !== true) return wakeAlarm.stopTest();
  if (!mainWindow.isFocused()) throw new Error("Bring Settings to the front before testing.");
  return wakeAlarm.test();
});

const music = new ReadAloudMusic();
ipcMain.handle("nimis:reading-music", (event, active: boolean) => {
  if (appWindow(event.sender) && event.senderFrame === event.sender.mainFrame && !quitting) {
    return music.setActive(active === true);
  }
});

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
  incognito?.listen(mainWindow, () => quitting || !backend ? null : { rpc: backend, ready: backendReady });
  mainWindow.webContents.on("did-start-loading", () => wakeAlarm.stopTest());
  mainWindow.webContents.on("render-process-gone", () => wakeAlarm.stopTest());
  mainWindow.webContents.on("did-start-loading", () => tellBackend("windowLoading"));
  mainWindow.webContents.on("did-navigate", () => void music.setActive(false));
  mainWindow.webContents.on("render-process-gone", () => void music.setActive(false));
  mainWindow.webContents.on("did-finish-load", started);
  // A page that won't load counts as started too, unless a launcher is waiting to see whether this
  // build works: then it starts the one before it again (see launchWhenExited).
  mainWindow.webContents.on("did-fail-load", (_e, _code, _description, _url, isMainFrame) => {
    if (isMainFrame && !process.env[LAUNCH_ENV.watched]) started();
  });
  mainWindow.on("closed", () => {
    wakeAlarm.stopTest();
    void music.setActive(false);
    mainWindow = null;
    sendWindowState();
    // Closed before its page loaded: the app got that far, and the threads shouldn't wait for another window.
    if (!process.env[LAUNCH_ENV.watched]) started();
    // Threads' own windows go with it, so there's never one without the main window to go back to.
    for (const win of threadWindows.values()) win.close();
    // The pages were in the windows; a new window starts without them.
    browser.closeAll();
  });
  mainWindow.on("focus", () => {
    // flashFrame keeps flashing until it's turned off.
    mainWindow?.flashFrame(false);
    sendWindowState();
  });
  mainWindow.on("blur", sendWindowState);

  guardAppPage(mainWindow);
  loadApp(mainWindow);
}

/** The app's page stays put, and opens external links in the browser, never inside the app's windows. */
function guardAppPage(win: BrowserWindow): void {
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (externalLinkAllowed(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}

/** Loads the app's page; `thread` pins it to one thread (see openThreadWindow). */
function loadApp(win: BrowserWindow, thread?: string): void {
  const query: Record<string, string> = thread === undefined ? {} : { thread };
  if (process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    void win.loadURL(url.toString());
  } else void win.loadFile(join(import.meta.dirname, "../renderer/index.html"), { query });
}

/** The app window, main or a thread's own, whose page `sender` is. */
function appWindow(sender: Electron.WebContents): BrowserWindow | undefined {
  if (mainWindow && sender === mainWindow.webContents) return mainWindow;
  for (const win of threadWindows.values()) if (sender === win.webContents) return win;
}

/** Thread ids are UUIDs; anything else isn't a local thread (a paired desktop's, say). */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Shows a thread in a window of its own, beside the main window: the same page, pinned to the thread,
 * with its own port to the backend. One per thread; asking again brings it forward. The thread's
 * browser page moves into it while it's open (see ElectronBrowserHost.rehome), and it closes with the
 * main window.
 */
function openThreadWindow(threadId: string): void {
  const existing = threadWindows.get(threadId);
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 1000,
    height: 860,
    // Wider than the phone layout (narrow.ts), which has no room for the title bar's buttons.
    minWidth: 800,
    minHeight: 480,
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
  threadWindows.set(threadId, win);
  browser.rehome(threadId);
  // Before the window goes, while the browser page can still be taken out of it.
  const release = () => {
    if (threadWindows.get(threadId) !== win) return;
    threadWindows.delete(threadId);
    browser.rehome(threadId);
    sendThreadWindows();
    sendWindowState();
  };
  win.on("close", release);
  win.on("closed", release);
  win.on("focus", () => {
    mainWindow?.flashFrame(false);
    sendWindowState();
  });
  win.on("blur", sendWindowState);
  // As in the main window: a page that goes stops the reading music it may have started.
  win.webContents.on("did-navigate", () => void music.setActive(false));
  win.webContents.on("render-process-gone", () => void music.setActive(false));
  guardAppPage(win);
  loadApp(win, threadId);
  sendThreadWindows();
}

/** Which threads have windows of their own, for every app page. */
function threadWindowsState(): { open: string[] } {
  return { open: [...threadWindows.keys()] };
}

function sendThreadWindows(): void {
  const state = threadWindowsState();
  for (const win of [mainWindow, ...threadWindows.values()]) {
    if (win && !win.isDestroyed()) win.webContents.send("nimis:thread-windows", state);
  }
}

ipcMain.handle("nimis:open-thread-window", (event, threadId: unknown) => {
  if (!appWindow(event.sender) || event.senderFrame !== event.sender.mainFrame || quitting || !mainWindow) return;
  if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) throw new Error("That thread can't open in its own window.");
  openThreadWindow(threadId);
});
// A thread's window shows just its thread: anything else it opens goes to the main window.
ipcMain.on("nimis:show-in-main", (event, view: unknown) => {
  const from = appWindow(event.sender);
  if (!from || from === mainWindow || !mainWindow || quitting) return;
  if (!view || typeof view !== "object" || typeof (view as { kind?: unknown }).kind !== "string") return;
  showWindow();
  mainWindow.webContents.send("nimis:show-view", view);
});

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
  // Only the app's own pages: the browser pages have no preload, but they're never given one either way.
  if (!appWindow(sender)) return;
  sender.send("nimis:thread-windows", threadWindowsState());
  void backendReady.then(() => {
    if (sender.isDestroyed() || !backendProcess) return;
    const { port1, port2 } = new MessageChannelMain();
    // MCP forms show in the main window only (see connectWindow).
    backendProcess.postMessage({ kind: WINDOW_PORT, forms: sender === mainWindow?.webContents }, [port1]);
    sender.postMessage("nimis:port", null, [port2]);
  });
});

/** The main process's own event loop, for the performance monitor. */
const mainLoop = new LoopSampler();

/** Records every process for a few seconds into a trace Perfetto opens, and shows it in Finder. */
async function recordTrace(seconds: number): Promise<string> {
  await contentTracing.startRecording({
    included_categories: [
      "toplevel",
      "benchmark",
      "blink",
      "blink.user_timing",
      "cc",
      "gpu",
      "viz",
      "v8.execute",
      "devtools.timeline",
      "disabled-by-default-devtools.timeline",
      "disabled-by-default-devtools.timeline.frame",
      "disabled-by-default-v8.cpu_profiler",
      "loading",
      "input",
      "ipc",
      "electron",
    ],
  });
  // The trace doesn't name the main process's JavaScript functions, so profile them alongside it.
  const stopProfile = await startCpuProfile();
  await new Promise((r) => setTimeout(r, seconds * 1000));
  const stem = join(tmpdir(), `nimis-trace-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  writeFileSync(`${stem}-main.cpuprofile`, JSON.stringify(await stopProfile()));
  const path = await contentTracing.stopRecording(`${stem}.json`);
  shell.showItemInFolder(path);
  return path;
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
const locked = installedMac || takeSingleInstanceLock();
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
  void backendReady.then(markReady).catch(() => {});
}

function markReady(): void {
  if (hasStarted || !backendProcess || quitting) return;
  hasStarted = true;
  writePidFile(runRoot, { pid: process.pid, dir: app.getAppPath() });
  tellBackend("started");
}

// `npm run relaunch` asks nimis to quit this way; quit as from the menu, so threads resume in the next one.
// So does Ctrl-C on `npm run dev`, or a closed terminal: sessions run in process groups of their own,
// which those signals don't reach, so nimis stops them on the way out.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => app.quit());

app.whenReady().then(async () => {
  if (!(await locked)) {
    app.quit();
    return;
  }
  // A notification left from the last run (one that quit before clearing it, or crashed) does nothing now.
  if (!smoke && process.platform === "darwin") Notification.removeAll();
  if (!app.isPackaged && process.platform === "darwin") app.dock?.setIcon(iconFile());
  startBackend();
  createWindow();
  if (!smoke) installCaptureShortcut(() => {
    if (quitting) return;
    showWindow();
    return mainWindow?.webContents;
  });
  app.on("activate", () => {
    if (!mainWindow && !quitting) createWindow();
  });
});

// Quitting waits for the backend to stop its sessions (so running threads resume in the next nimis)
// and take its notifications away, then quits for real.
app.on("before-quit", (e) => {
  wakeAlarm.stop();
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
// The window has closed. Finish even a pause that was still in flight before exiting.
app.once("will-quit", (event) => {
  event.preventDefault();
  void music.setActive(false).then(() => {
    removePidFile(runRoot, process.pid);
    // A synchronously resolved promise can run inside will-quit, while
    // Electron still ignores a second quit. Let that event unwind first.
    setImmediate(() => app.quit());
  });
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
