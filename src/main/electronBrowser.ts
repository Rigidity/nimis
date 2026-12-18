// The Electron app's BrowserHost: one WebContentsView per thread, drawn over the panel's placeholder
// in the window showing the thread: its own window while it has one, else the main window. The agent's tools read the page through a helper in an isolated world
// (browserPage.ts) and act on it with real input events through the DevTools protocol
// (webContents.debugger), so what it does looks to the page like a user, and the user sees it happen.
//
// The page is arbitrary web content, so it gets no preload and no Node, runs sandboxed with context
// isolation, can't open windows or ask for permissions, and can't navigate outside http(s) and file.

import { randomUUID } from "node:crypto";
import { type BrowserWindow, type NativeImage, session, WebContentsView, type WebContents } from "electron";
import { type BrowserNavigation, type BrowserRect, type BrowserState, type BrowserViewport, placePage } from "@shared/types";
import {
  acceptsDialog,
  allowsNavigation,
  assertAllowedUrl,
  assertBrowserPartition,
  awaitLoad,
  type BrowserHost,
  type BrowserListener,
  type BrowserScreenshot,
  type BrowserTarget,
  keyEventParams,
  NO_PAGE,
  popupTarget,
  laidOut,
  pushConsole,
  sameShape,
} from "./browser";
import { pageCall } from "./browserPage";

/** The isolated world the page helper runs in; any id the app doesn't otherwise use. */
const HELPER_WORLD = 1717;
/** The size a page lays out at until the panel first shows it. */
const DEFAULT_SIZE = { width: 1280, height: 800 };
/** The longest a screenshot or evaluate may take, so a hung page can't hang the tool call. */
const CALL_TIMEOUT_MS = 20_000;
/** The longest settle waits for a resized page to lay out and draw. */
const SETTLE_TIMEOUT_MS = 1000;
/** What evaluate returns at most. */
const EVALUATE_LIMIT = 20_000;

interface TemporaryPage {
  profile: Electron.Session;
  view?: WebContentsView;
  retiring?: boolean;
  closing?: Promise<void>;
}

interface Page {
  partition: string;
  view: WebContentsView;
  /** The window the view is in. */
  win: BrowserWindow;
  console: string[];
  /** The last main-frame load failure, cleared when the next load starts. */
  error: string | null;
  viewport: BrowserViewport;
  /** Where the panel last showed the page, in the window's CSS pixels; null until it first does. */
  rect: BrowserRect | null;
  /** The zoom the page is drawn at, so that it lays out at its viewport's width (see viewportLayout). */
  zoom: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} seconds.`)), ms);
    promise.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

/** Errors Chromium reports when a load is superseded or turned into a download; not failures. */
const IGNORED_LOAD_ERRORS = new Set([-3 /* ERR_ABORTED */]);

export class ElectronBrowserHost implements BrowserHost {
  private pages = new Map<string, Page>();
  private securedPartitions = new Set<string>();

  constructor(
    /** The window a thread's page belongs in, or null without one. */
    private window: (threadId: string) => BrowserWindow | null,
    private listener: BrowserListener,
  ) {}

  // Never put temporary views in pages: normal inspection, console and listener
  // routes must not be able to discover them even with the correct ID.
  private temporary = new Map<string, TemporaryPage>();
  private teardownGeneration = 0;

  async openTemporary(id: string): Promise<void> {
    const existing = this.temporary.get(id);
    if (existing?.closing) {
      // The backend can exit while a window reopen waits for the old profile.
      const generation = this.teardownGeneration;
      await existing.closing;
      if (generation !== this.teardownGeneration) throw new Error("Temporary browser unavailable.");
    } else if (existing?.view && !existing.retiring && !existing.view.webContents.isDestroyed()) return;
    if (!id || this.temporary.has(id)) throw new Error("Temporary browser unavailable.");
    const profile = session.fromPartition(`nimis-temporary-${randomUUID()}`, { cache: false });
    if (profile === session.defaultSession || profile.isPersistent()) throw new Error("Temporary browser unavailable.");
    const entry: TemporaryPage = { profile };
    this.temporary.set(id, entry);
    try {
      this.lockDown(profile);
      entry.view = this.createView({ session: profile });
      const wc = entry.view.webContents;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      wc.on("will-navigate", (event) => event.preventDefault());
      await withTimeout(wc.loadURL("about:blank"), CALL_TIMEOUT_MS, "Temporary browser");
      if (this.temporary.get(id) !== entry || entry.retiring) throw new Error();
    } catch {
      if (this.temporary.get(id) === entry) await this.closeTemporary(id);
      throw new Error("Temporary browser unavailable.");
    }
  }

  async closeTemporary(id: string): Promise<void> {
    const entry = this.temporary.get(id);
    if (!entry) return;
    // An unsuccessful close can leave a live view. Only cleanup can use it again.
    entry.retiring = true;
    return entry.closing ??= Promise.resolve().then(async () => {
      const wc = entry.view?.webContents;
      if (wc && !wc.isDestroyed()) {
        let onDestroyed!: () => void;
        const destroyed = new Promise<void>((done) => { onDestroyed = done; });
        wc.once("destroyed", onDestroyed);
        try {
          wc.close();
          await withTimeout(destroyed, CALL_TIMEOUT_MS, "Temporary browser");
        } finally {
          wc.off("destroyed", onDestroyed);
        }
      }
      const { profile } = entry;
      const cleared = await Promise.allSettled([profile.closeAllConnections(), profile.clearAuthCache(), profile.clearData()]);
      if (cleared.some((result) => result.status === "rejected")) throw new Error();
      this.temporary.delete(id);
    }).catch(() => {
      entry.closing = undefined;
      throw new Error("Temporary browser cleanup failed.");
    });
  }

  // The main process can outlive a crashed backend. Keep failed cleanup for retry.
  closeTemporaryPages(): void {
    this.teardownGeneration++;
    for (const id of this.temporary.keys()) {
      void this.closeTemporary(id).catch(() => console.warn("[nimis] Temporary browser cleanup failed."));
    }
  }

  private createView(profile: { partition: string } | { session: Electron.Session }) {
    return new WebContentsView({
      webPreferences: {
        ...profile,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        webviewTag: false,
        safeDialogs: true,
        spellcheck: false,
        // Each page keeps its own zoom (which fits its viewport to the panel), rather than sharing
        // it with every page of the same origin, as Chromium does by default.
        zoomMode: "isolated",
      },
    });
  }

  open(threadId: string, partition: string): BrowserState {
    assertBrowserPartition(partition, this.pages.get(threadId)?.partition);
    const existing = this.state(threadId);
    if (existing) return existing;
    const win = this.window(threadId);
    if (!win) throw new Error("The Nimis window isn't open.");
    this.secure(partition);
    const view = this.createView({ partition });
    view.setBackgroundColor("#ffffff");
    view.setVisible(false);
    view.setBounds({ x: 0, y: 0, ...DEFAULT_SIZE });
    win.contentView.addChildView(view);
    const page: Page = { partition, view, win, console: [], error: null, viewport: "desktop", rect: null, zoom: 1 };
    this.pages.set(threadId, page);
    this.wire(threadId, page);
    void view.webContents.loadURL("about:blank").catch(() => {});
    const state = this.state(threadId)!;
    this.listener(threadId, state);
    return state;
  }

  close(threadId: string): void {
    const page = this.pages.get(threadId);
    if (!page) return;
    this.pages.delete(threadId);
    if (!page.win.isDestroyed()) page.win.contentView.removeChildView(page.view);
    if (!page.view.webContents.isDestroyed()) page.view.webContents.close();
    this.listener(threadId, null);
  }

  /**
   * Moves a thread's page to the window it now belongs in (its own window opened or closed), hidden
   * until that window's panel places it.
   */
  rehome(threadId: string): void {
    const page = this.pages.get(threadId);
    const win = this.window(threadId);
    if (!page || win === page.win || page.view.webContents.isDestroyed()) return;
    // Nowhere left to show it (every window closing): close it, as closeAll would have.
    if (!win) {
      if (page.win.isDestroyed()) this.close(threadId);
      return;
    }
    if (!page.win.isDestroyed()) page.win.contentView.removeChildView(page.view);
    page.view.setVisible(false);
    page.rect = null;
    page.win = win;
    win.contentView.addChildView(page.view);
  }

  /** Closes every page; the main window, which the other windows close with, has closed. */
  closeAll(): void {
    this.closeTemporaryPages();
    for (const id of [...this.pages.keys()]) this.close(id);
  }

  state(threadId: string, expectedPartition?: string): BrowserState | null {
    const page = this.pages.get(threadId);
    if (page) assertBrowserPartition(page.partition, expectedPartition);
    if (!page || page.view.webContents.isDestroyed()) return null;
    const wc = page.view.webContents;
    const url = wc.getURL() || "about:blank";
    const title = wc.getTitle();
    return {
      threadId,
      url,
      title: title === url ? "" : title,
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      error: page.error,
      display: "native",
      viewport: page.viewport,
    };
  }

  async navigate(threadId: string, navigation: BrowserNavigation, timeoutMs: number, expectedPartition?: string): Promise<void> {
    const page = this.page(threadId, expectedPartition);
    const wc = page.view.webContents;
    let loading: Promise<void>;
    switch (navigation.kind) {
      case "url":
        assertAllowedUrl(navigation.url);
        loading = wc.loadURL(navigation.url);
        break;
      case "back":
        if (!wc.navigationHistory.canGoBack()) throw new Error("There's no page to go back to.");
        loading = this.loaded(wc);
        wc.navigationHistory.goBack();
        break;
      case "forward":
        if (!wc.navigationHistory.canGoForward()) throw new Error("There's no page to go forward to.");
        loading = this.loaded(wc);
        wc.navigationHistory.goForward();
        break;
      case "reload":
        loading = this.loaded(wc);
        wc.reload();
        break;
      default: {
        const unknown: never = navigation;
        throw new Error(`Unknown navigation ${JSON.stringify(unknown)}`);
      }
    }
    // A failed load is also shown in the panel (state.error), so one nobody waits for isn't lost.
    const failure = loading.then(
      () => null,
      (err: { code?: string; errno?: number; message?: string }) => (err?.errno !== undefined && IGNORED_LOAD_ERRORS.has(err.errno) ? null : (err?.code ?? err?.message ?? String(err))),
    );
    await awaitLoad(failure, timeoutMs);
  }

  async snapshot(threadId: string, expectedPartition?: string): Promise<string> {
    return (await this.helper(threadId, expectedPartition, "snapshot")) as string;
  }

  async screenshot(threadId: string, expectedPartition?: string): Promise<BrowserScreenshot> {
    let shot = await this.capture(threadId, expectedPartition);
    // A frame drawn before a resize finished has the old shape; take it again once.
    if (!sameShape(shot.image.getSize(), shot.viewport)) shot = await this.capture(threadId, expectedPartition);
    let { image } = shot;
    // Captured in device pixels; scaled to CSS pixels so a point in it is a point to click. Scaled by
    // its width alone, so a frame that still doesn't match the viewport keeps its shape.
    if (image.getSize().width !== shot.viewport.width) image = image.resize({ width: shot.viewport.width, quality: "good" });
    const { width, height } = image.getSize();
    return { data: image.toJPEG(80).toString("base64"), mimeType: "image/jpeg", width, height };
  }

  /** The page's next drawn frame, and the size it lays out at. */
  private async capture(threadId: string, expectedPartition?: string): Promise<{ image: NativeImage; viewport: { width: number; height: number } }> {
    const wc = this.page(threadId, expectedPartition).view.webContents;
    await this.settle(threadId, expectedPartition);
    const viewport = (await this.helper(threadId, expectedPartition, "viewport")) as { width: number; height: number };
    const image = await withTimeout(wc.capturePage(), CALL_TIMEOUT_MS, "Taking the screenshot");
    if (image.isEmpty()) throw new Error("The page couldn't be captured. Ask the user to show this thread's browser panel, then try again.");
    return { image, viewport };
  }

  async settle(threadId: string, expectedPartition?: string): Promise<void> {
    const page = this.page(threadId, expectedPartition);
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    for (;;) {
      let size: { width: number; height: number };
      try {
        size = (await withTimeout(this.helper(threadId, expectedPartition, "painted"), SETTLE_TIMEOUT_MS, "Drawing the page")) as { width: number; height: number };
      } catch {
        return; // Between documents, say: whatever reads the page next reports that.
      }
      if (laidOut(size, page.view.getBounds(), page.zoom) || Date.now() >= deadline) return;
    }
  }

  async click(threadId: string, target: BrowserTarget, expectedPartition?: string): Promise<string> {
    const { x, y, what } = (await this.helper(threadId, expectedPartition, "point", target)) as { x: number; y: number; what: string };
    const mouse = { x, y, button: "left", clickCount: 1 };
    await this.cdp(threadId, expectedPartition, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.cdp(threadId, expectedPartition, "Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
    await this.cdp(threadId, expectedPartition, "Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
    return what;
  }

  async type(threadId: string, text: string, target: BrowserTarget | null, clear: boolean, expectedPartition?: string): Promise<string> {
    const what = (await this.helper(threadId, expectedPartition, "focus", target, clear)) as string;
    if (text) await this.cdp(threadId, expectedPartition, "Input.insertText", { text });
    else if (clear) await this.press(threadId, "Backspace", expectedPartition);
    return what;
  }

  async press(threadId: string, key: string, expectedPartition?: string): Promise<void> {
    const params = keyEventParams(key);
    await this.cdp(threadId, expectedPartition, "Input.dispatchKeyEvent", { type: params.text ? "keyDown" : "rawKeyDown", ...params });
    await this.cdp(threadId, expectedPartition, "Input.dispatchKeyEvent", { type: "keyUp", ...params, text: undefined, commands: undefined });
  }

  async scroll(threadId: string, dx: number, dy: number, target: BrowserTarget | null, expectedPartition?: string): Promise<string> {
    return (await this.helper(threadId, expectedPartition, "scroll", target, dx, dy)) as string;
  }

  async evaluate(threadId: string, expression: string, expectedPartition?: string): Promise<string> {
    const wc = this.page(threadId, expectedPartition).view.webContents;
    const value = await withTimeout(wc.executeJavaScript(expression, true), CALL_TIMEOUT_MS, "The expression");
    const json = value === undefined ? "undefined" : (JSON.stringify(value, null, 2) ?? String(value));
    return json.length > EVALUATE_LIMIT ? `${json.slice(0, EVALUATE_LIMIT)}… (${json.length} characters in all)` : json;
  }

  async waitFor(threadId: string, condition: { text?: string; selector?: string }, timeoutMs: number, expectedPartition?: string): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        if (await this.helper(threadId, expectedPartition, "has", condition)) return true;
      } catch (err) {
        // A bad selector won't get better, nor a closed page; a page between documents will.
        this.page(threadId, expectedPartition);
        if (err instanceof Error && /selector/.test(err.message)) throw err;
      }
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  consoleMessages(threadId: string, expectedPartition?: string): string[] {
    return [...this.page(threadId, expectedPartition).console];
  }

  clearConsole(threadId: string, expectedPartition?: string): void {
    this.page(threadId, expectedPartition).console.length = 0;
  }

  place(threadId: string, rect: BrowserRect | null, expectedPartition?: string): void {
    const page = this.pages.get(threadId);
    if (page) assertBrowserPartition(page.partition, expectedPartition);
    if (!page || page.win.isDestroyed() || page.view.webContents.isDestroyed()) return;
    const win = page.win;
    if (!rect) {
      const hadFocus = page.view.webContents.isFocused();
      page.view.setVisible(false);
      if (hadFocus) win.webContents.focus();
      return;
    }
    // Only one page shows at a time in a window: the one in the thread on screen.
    for (const [id, other] of this.pages) if (id !== threadId && other.win === win) other.view.setVisible(false);
    page.rect = rect;
    this.layOut(page, win);
    page.view.setVisible(true);
  }

  setViewport(threadId: string, viewport: BrowserViewport, expectedPartition?: string): void {
    const page = this.pages.get(threadId);
    if (page) assertBrowserPartition(page.partition, expectedPartition);
    if (!page || page.view.webContents.isDestroyed() || page.viewport === viewport) return;
    page.viewport = viewport;
    if (!page.win.isDestroyed()) this.layOut(page, page.win);
    this.listener(threadId, this.state(threadId));
  }

  /**
   * Sizes and zooms the page for its viewport in the spot the panel last gave it. Until the panel has
   * shown it, the page lays out at DEFAULT_SIZE, which is the desktop viewport at full size.
   */
  private layOut(page: Page, win: BrowserWindow): void {
    // The renderer measures in CSS pixels, which the window's zoom scales.
    const placed = page.rect ? placePage(page.rect, win.webContents.getZoomFactor(), page.viewport) : placePage({ x: 0, y: 0, ...DEFAULT_SIZE }, 1, page.viewport);
    page.view.setBounds({ x: placed.x, y: placed.y, width: placed.width, height: placed.height });
    page.zoom = placed.zoom;
    this.applyZoom(page);
  }

  /** Sets the page's zoom, unless it already has it. */
  private applyZoom(page: Page): void {
    const wc = page.view.webContents;
    if (!wc.isDestroyed() && Math.abs(wc.getZoomFactor() - page.zoom) > 0.001) wc.setZoomFactor(page.zoom);
  }

  private page(threadId: string, expectedPartition?: string): Page {
    const page = this.pages.get(threadId);
    if (!page || page.view.webContents.isDestroyed()) throw new Error(NO_PAGE);
    assertBrowserPartition(page.partition, expectedPartition);
    return page;
  }

  /** Calls the page helper in its isolated world, installing it first if this document hasn't got it. */
  private async helper(threadId: string, expectedPartition: string | undefined, method: string, ...args: unknown[]): Promise<unknown> {
    const wc = this.page(threadId, expectedPartition).view.webContents;
    return withTimeout(wc.executeJavaScriptInIsolatedWorld(HELPER_WORLD, [{ code: pageCall(method, ...args) }], true), CALL_TIMEOUT_MS, "Reading the page");
  }

  /** Sends a DevTools protocol command to the page, attaching the debugger if it isn't. */
  private async cdp(threadId: string, expectedPartition: string | undefined, method: string, params: Record<string, unknown>): Promise<unknown> {
    const wc = this.page(threadId, expectedPartition).view.webContents;
    this.attachDebugger(threadId, wc);
    return wc.debugger.sendCommand(method, params);
  }

  private attachDebugger(threadId: string, wc: WebContents): void {
    if (wc.debugger.isAttached()) return;
    wc.debugger.attach("1.3");
    // Dialogs would block the page (and the agent) until someone answered them, and a page could
    // use them to nag. Alerts are accepted, the rest dismissed, and each is noted in the console.
    void wc.debugger.sendCommand("Page.enable").catch(() => {});
    wc.debugger.on("message", (_e, method, params: { type?: string; message?: string }) => {
      if (method !== "Page.javascriptDialogOpening") return;
      const page = this.pages.get(threadId);
      const accept = acceptsDialog(params.type);
      if (page?.view.webContents === wc) pushConsole(page.console, `[dialog] ${params.type}: ${params.message ?? ""} (${accept ? "accepted" : "dismissed"} by Nimis)`);
      void wc.debugger.sendCommand("Page.handleJavaScriptDialog", { accept }).catch(() => {});
    });
  }

  /** Resolves when the page next finishes loading; rejects if its main frame fails to load. */
  private loaded(wc: WebContents): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => (wc.off("did-stop-loading", done), wc.off("did-fail-load", failed), resolve());
      const failed = (_e: unknown, errno: number, description: string, _url: string, isMainFrame: boolean) => {
        if (!isMainFrame) return;
        wc.off("did-stop-loading", done);
        wc.off("did-fail-load", failed);
        reject(Object.assign(new Error(description), { errno, code: description }));
      };
      wc.on("did-stop-loading", done);
      wc.on("did-fail-load", failed);
    });
  }

  private wire(threadId: string, page: Page): void {
    const wc = page.view.webContents;
    const changed = () => {
      if (this.pages.get(threadId) === page) this.listener(threadId, this.state(threadId));
    };
    this.attachDebugger(threadId, wc);
    wc.on("did-start-loading", () => {
      page.error = null;
      changed();
    });
    wc.on("did-stop-loading", changed);
    wc.on("did-navigate", () => {
      // A new document can come with Chromium's default zoom; keep the one that fits the viewport.
      this.applyZoom(page);
      changed();
    });
    wc.on("did-navigate-in-page", changed);
    wc.on("page-title-updated", changed);
    wc.on("did-fail-load", (_e, errno, description, url, isMainFrame) => {
      if (!isMainFrame || IGNORED_LOAD_ERRORS.has(errno)) return;
      page.error = `${description} (${url})`;
      pushConsole(page.console, `[load failed] ${url}: ${description}`);
      changed();
    });
    wc.on("console-message", (details) => {
      pushConsole(page.console, `[${details.level}] ${details.message}${details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : ""}`);
    });
    wc.on("render-process-gone", (_e, details) => {
      page.error = `The page crashed (${details.reason}). Reload it to carry on.`;
      pushConsole(page.console, `[crashed] ${details.reason}`);
      changed();
    });
    // Links that open a new window (target=_blank, window.open) open in this page instead.
    wc.setWindowOpenHandler(({ url }) => {
      const target = popupTarget(url);
      if (target) void wc.loadURL(target).catch(() => {});
      return { action: "deny" };
    });
    // The page may only go to web pages (and files, when the agent or user opened one).
    const guard = (e: { preventDefault(): void; url: string; isMainFrame: boolean }) => {
      if (!allowsNavigation(e.url, e.isMainFrame)) e.preventDefault();
    };
    wc.on("will-navigate", guard);
    wc.on("will-redirect", guard);
    // beforeunload prompts would otherwise keep the page from closing.
    wc.on("will-prevent-unload", (e) => e.preventDefault());
  }

  /** Locks down a partition the first time a page uses it: no permissions, no downloads. */
  private secure(partition: string): void {
    if (this.securedPartitions.has(partition)) return;
    this.securedPartitions.add(partition);
    this.lockDown(session.fromPartition(partition));
  }

  private lockDown(ses: Electron.Session): void {
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.on("will-download", (e) => e.preventDefault());
  }
}
