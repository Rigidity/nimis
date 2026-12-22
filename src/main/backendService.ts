import { localEvent } from "@shared/privacy";
// Everything nimis runs in its backend process (see backendProcess.ts): the database, the backend and
// its handlers, remote access, relaunching, voice input and the logic of system notifications. The
// main process keeps only what needs Electron (the window, the browser pages, dialogs, notifications
// on screen, the Dock) and does it when asked, through MainHost.
//
// Before this ran in the main process, whose thread also passes input to the window and puts its
// frames on screen on macOS: a backend busy for half a second (reading and parsing a long thread's
// events, say) froze typing, scrolling and drawing in the window for as long. Here it can only make
// answers wait.
//
// Kept free of Electron so tests can run it in-process.

import { INCOGNITO_ENABLED } from "@shared/incognito";
import { incognitoSession } from "./incognitoSession";
import { readPlanUsage } from "./providers";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { LoopSample, PerfProcess } from "@shared/perf";
import { type BackendEvent, type BrowserState, DEFAULT_READ_ALOUD_VOICE } from "@shared/types";
import { createHandlers, type Handlers } from "./api";
import type { WakeRequest, WakeResult } from "./wake";
import { Backend, DEFAULT_SETTINGS } from "./backend";
import type { BrowserHost } from "./browser";
import { Store } from "./db";
import { type NotificationHandlers, type NotificationSpec, Notifier, ThreadOpener, withNotifications } from "./notifications";
import { launch } from "./openIn";
import { readDatabaseState, Relauncher } from "./relaunch";
import { proxyTo, RemoteAccess, serveStatic, type CallTable } from "./remote";
import { WhisperCppSpeech } from "./speech";
import { KokoroReadAloud } from "./readAloud";

export interface BackendConfig {
  /** The app's data folder: the database, images and voice models live here. */
  userData: string;
  /** The folder the app runs from, for relaunching. */
  appPath: string;
  /** Where relaunch builds go (see relaunch.ts). */
  runRoot: string;
  /** The main process, whose exit a relaunched build waits for. */
  mainPid: number;
  /** electron-vite's dev server in development, which paired devices are served from; else null. */
  rendererUrl: string | null;
  /** The relaunch this app was started for, if a thread asked for one (launchedFor, from the main process's environment). */
  launchedFor: { id: string; fellBack: boolean } | null;
  /** The built UI, served to paired devices when there's no dev server. */
  rendererDir: string;
}

/** What the window looks like to the backend: whether there is one, and whether it has the focus. */
export interface WindowState {
  open: boolean;
  focused: boolean;
}

/** What the backend asks the main process to do: everything that needs Electron. */
export interface MainHost {
  elicit?: import("./desktopForms").Elicit;
  wake(request: WakeRequest, accepted: () => void): Promise<WakeResult>;
  pickDirectory(): Promise<string | null>;
  openPath(path: string): Promise<void>;
  /** Shows a system notification; clicks on it come back through BackendService.notificationClicked. */
  showNotification(id: string, spec: NotificationSpec): void;
  closeNotification(id: string): void;
  /** Bounces the Dock icon (flashes the taskbar button elsewhere). */
  bounce(): void;
  /** Shows the window, opening one if it was closed, and brings nimis in front of other apps. */
  bringToFront(): void;
  /** Quits the app, as from the menu. */
  quit(): void;
  /** The main process's event loop and every process's CPU and memory, for the performance monitor. */
  perf(): Promise<{ main: LoopSample; processes: PerfProcess[] }>;
  privateTrace(step: import("./privateTrace").TraceStep): Promise<void>;
  /** Records a trace of every process for a few seconds and returns its path. */
  recordTrace(seconds: number): Promise<string>;
  /** The threads' browser pages, which live in the main process's window. */
  browser: BrowserHost;
}

/** What the main process tells the backend: the window and notifications, as they change. */
export interface BackendService {
  handlers: Handlers;
  incognito?: ReturnType<typeof incognitoSession>;
  /** Starts sending a window's events to `send`; returns a function that stops. */
  addWindow(send: (event: BackendEvent) => void): () => void;
  windowState(state: WindowState): void;
  /** The window started loading its page, so it won't hear an opened thread until it asks for the threads. */
  windowLoading(): void;
  notificationDismissed(id: string): void;
  notificationClicked(id: string): void;
  notificationAction(id: string, index: number): void;
  /** The wake-up alarm's phrase as a WAV file, in Read aloud's voice. Rejects if that's off or its model was never downloaded. */
  speakAlarm(phrase: string): Promise<Uint8Array>;
  /** A thread's browser page changed (or closed, with null). */
  browserUpdated(threadId: string, state: BrowserState | null): void;
  /**
   * The window's page has loaded (or this app has otherwise got far enough), so this build works:
   * resumes the threads a quit cut off. Not before, so a build that dies on the way leaves them to the
   * one a relaunch's launcher starts instead (see launchWhenExited).
   */
  started(): void;
  /** Stops everything as the app quits, leaving running threads to resume in the next nimis. */
  shutdown(): Promise<void>;
}

/** Makes the backend; tests pass one driven by the fake agent. */
export type MakeBackend = (store: Store, emit: (event: BackendEvent) => void, options: { elicit?: MainHost["elicit"]; wake: MainHost["wake"]; browser: BrowserHost; imagesDir: string; dataDir: string; runDir: string; relauncher: Relauncher; desktopUpdates: Relauncher }) => Backend;

/** What the real backend gets besides the service's options: plan usage read between turns. */
export const REAL_BACKEND_OPTIONS = { usageReader: readPlanUsage };

const realBackend: MakeBackend = (store, emit, options) => new Backend(store, emit, undefined, undefined, undefined, { ...options, ...REAL_BACKEND_OPTIONS });

export function startBackend(config: BackendConfig, main: MainHost, makeBackend: MakeBackend = realBackend): BackendService {
  const databaseFile = join(config.userData, "nimis.db");
  const store = new Store(databaseFile);
  const windows = new Set<(event: BackendEvent) => void>();
  /** Whether main's trace guard has private threads, so this Mac's window may get them (see showPrivate). */
  let privateShown = false;
  let windowState: WindowState = { open: false, focused: false };
  const inBackground = () => !windowState.open || !windowState.focused;
  // Assigned below; events raised while the backend starts find it missing (and notifications off).
  let backend: Backend | undefined;
  let remote: RemoteAccess | undefined;

  function emit(event: BackendEvent): void {
    // This Mac's windows show private threads, once the trace guard allows. Paired devices, notifications and the Dock don't.
    const local = localEvent(event, store);
    if (!local || privateShown) for (const send of windows) send(event);
    if (local) return;
    remote?.broadcast(event);
    if (event.type === "thread-attention" || event.type === "paired-attention") requestAttention();
    notifier.handle(event);
  }

  /**
   * Bounces the Dock icon once when a thread needs the user while nimis is in the background. The
   * window plays the sound; this is what reaches someone in another app. Without a window there's
   * nothing to flash, and on macOS (as before notifications) no bounce either.
   */
  function requestAttention(): void {
    if (!windowState.open || !inBackground() || !backend?.getSettings().alertBounce) return;
    main.bounce();
  }

  /** Each notification on screen's click and button handlers, until the notifier closes it. */
  const shown = new Map<string, NotificationHandlers>();
  const notifier = new Notifier({
    show(spec, handlers) {
      const id = randomUUID();
      shown.set(id, handlers);
      main.showNotification(id, spec);
      return {
        close() {
          shown.delete(id);
          main.closeNotification(id);
        },
      };
    },
    dismissed: (id, stamp, exact) => {
      if (id.startsWith("paired/")) backend?.desktops.dismissRemote(id, stamp);
      else if (stamp) backend?.desktops.dismiss(id, stamp, exact);
    },
    inBackground,
    // The backend can raise alerts while it starts, before it's assigned (DEFAULT_SETTINGS has notifications off).
    settings: () => backend?.getSettings() ?? DEFAULT_SETTINGS,
    thread: (threadId) => backend?.getThread(threadId),
    projectName: (projectId) => backend?.destinationName(projectId),
    pendingApprovals: () => backend?.pendingApprovals() ?? [],
    resolveApproval: (id, allow) => backend?.resolveApproval(id, allow),
    openThread(threadId) {
      main.bringToFront();
      opener.open(threadId);
    },
  });
  /** Shows the thread a clicked notification is about, once the window has loaded. */
  const opener = new ThreadOpener((threadId) => emit({ type: "open-thread", threadId }));

  // Relaunching nimis, from Settings or a thread's relaunch tool.
  const relauncher = new Relauncher({
    root: config.runRoot,
    running: config.appPath,
    database: () => readDatabaseState(databaseFile),
    emit: (state) => emit({ type: "relaunch-updated", state }),
    quit: () => main.quit(),
    appPid: config.mainPid,
    launchedFor: config.launchedFor,
    // Its UI comes from electron-vite's dev server, which goes when it quits.
    cannotRestart: config.rendererUrl ? "Nimis is running from `npm run dev`, so it can't start itself again as it is. Restart `npm run dev` instead, or relaunch into a branch." : undefined,
  });
  backend = makeBackend(store, emit, {
    elicit: main.elicit, wake: main.wake, browser: main.browser, imagesDir: join(config.userData, "images"), dataDir: config.userData, runDir: config.runRoot, relauncher, desktopUpdates: relauncher,
  });
  const running = backend;
  // Keep this capability off the common handler table shared with remote clients.
  const incognito = INCOGNITO_ENABLED && !config.rendererUrl
    ? incognitoSession(running.prepareIncognito(config.userData), () => running.getSettings(), store)
    : undefined;
  // Models are downloaded the first time voice input is used; whisper-server starts with the first recording.
  const speech = new WhisperCppSpeech({ modelsDir: join(config.userData, "models"), emit: (state) => emit({ type: "speech-updated", state }) });
  // A page with auto-read enabled prepares this model ahead of its first reply.
  const readAloud = new KokoroReadAloud({ modelsDir: join(config.userData, "models", "read-aloud"), emit: (state) => emit({ type: "read-aloud-updated", state }) });
  // Paired devices get the same UI: from electron-vite's dev server in development, else the built files.
  remote = new RemoteAccess({
    store,
    peer: (...args): Promise<unknown> => running.desktops.receive(...args),
    serveApp: config.rendererUrl ? proxyTo(config.rendererUrl) : serveStatic(config.rendererDir),
    onChange: (state) => emit({ type: "remote-access-updated", state }),
    voice: (text, signal, from) => running.askAssistant(text, { signal, from }),
    proposal: (id) => running.remoteProposal(id),
    approvalThread: (id) => running.approvalThread(id),
  });
  // Private threads stay in this Mac's window, so a performance trace must never capture them. Any
  // private thread, even one deleted since, keeps recording off until Nimis restarts (see
  // privateTrace.ts). RPCs to main arrive in order, so this lands before any recording request.
  // While a recording runs (or one this backend's predecessor started never finished), the window
  // gets no private threads.
  const allowPrivate = async () => {
    await main.privateTrace("private");
    if (privateShown) return;
    privateShown = true;
    // A window that loaded while they were withheld loads again, approvals and tasks included.
    for (const send of windows) send({ type: "resync" });
  };
  const showPrivate = async () => {
    if (!privateShown && store.hasLocalThreads()) await allowPrivate().catch(() => {});
    return privateShown;
  };
  void showPrivate();
  const handlers = withNotifications(
    createHandlers(backend, {
      pickDirectory: () => main.pickDirectory(),
      openPath: (path) => main.openPath(path),
      mainPerf: () => main.perf(),
      privateTrace: async step => {
        if (step === "private") return allowPrivate();
        // A recording starts only when nothing is withheld, so its end has nothing to bring back.
        await main.privateTrace(step);
      },
      showPrivate,
      traceBlocked: incognito?.active,
      recordTrace: (seconds) => main.recordTrace(seconds),
      launch,
      relaunch: relauncher,
      speech,
      readAloud,
      remote,
    }),
    notifier,
    opener,
  );
  // A paired caller must not learn whether a local-only conversation is active.
  const paired = {
    ...handlers,
    recordPerfTrace: () => { throw new Error("Performance recording unavailable."); },
  };
  void remote.start(paired as CallTable);

  const access = remote;
  return {
    handlers,
    incognito,
    addWindow(send) {
      windows.add(send);
      return () => windows.delete(send);
    },
    windowState(state) {
      windowState = state;
    },
    windowLoading: () => opener.loading(),
    notificationDismissed: (id) => shown.get(id)?.dismiss(),
    notificationClicked: (id) => shown.get(id)?.click(),
    notificationAction: (id, index) => shown.get(id)?.action(index),
    speakAlarm: async (phrase) => {
      if (!running.getSettings().readAloud || !readAloud.installed()) throw new Error("Read aloud is off, or its model isn't downloaded.");
      return readAloud.speak(phrase, DEFAULT_READ_ALOUD_VOICE, "alarm");
    },
    browserUpdated: (threadId, state) => emit({ type: "browser-updated", threadId, state }),
    started: () => void running.resumeInterrupted(),
    async shutdown() {
      notifier.clearAll();
      // Waits for the sessions' processes to exit, so none is left working when the next nimis resumes their threads.
      const sessionsStopped = running.shutdown();
      speech.close();
      readAloud.close();
      // Main kills the backend when this call settles, even on failure. A failed
      // cleanup must not cut short the other sessions' process shutdown.
      const results = await Promise.allSettled([sessionsStopped, access.stop(), incognito?.shutdown()]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    },
  };
}
