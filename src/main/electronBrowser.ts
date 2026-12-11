// The Electron app's BrowserHost: one WebContentsView per thread, drawn over the panel's placeholder
// in the main window. The agent's tools read the page through a helper in an isolated world
// (browserPage.ts) and act on it with real input events through the DevTools protocol
// (webContents.debugger), so what it does looks to the page like a user, and the user sees it happen.
//
// The page is arbitrary web content, so it gets no preload and no Node, runs sandboxed with context
// isolation, can't open windows or ask for permissions, and can't navigate outside http(s) and file.

import { type BrowserWindow, session, WebContentsView, type WebContents } from "electron";
import type { BrowserNavigation, BrowserRect, BrowserState } from "@shared/types";
import { allowedBrowserUrl, type BrowserHost, type BrowserListener, type BrowserScreenshot, type BrowserTarget, keyEventParams, pushConsole } from "./browser";
import { pageCall } from "./browserPage";

/** The isolated world the page helper runs in; any id the app doesn't otherwise use. */
const HELPER_WORLD = 1717;
/** The size a page lays out at until the panel first shows it. */
const DEFAULT_SIZE = { width: 1280, height: 800 };
/** The longest a screenshot or evaluate may take, so a hung page can't hang the tool call. */
const CALL_TIMEOUT_MS = 20_000;
/** What evaluate returns at most. */
const EVALUATE_LIMIT = 20_000;

interface Page {
  view: WebContentsView;
  console: string[];
  /** The last main-frame load failure, cleared when the next load starts. */
  error: string | null;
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
    private window: () => BrowserWindow | null,
    private listener: BrowserListener,
  ) {}

  open(threadId: string, partition: string): BrowserState {
    const existing = this.state(threadId);
    if (existing) return existing;
    const win = this.window();
    if (!win) throw new Error("The nimis window isn't open.");
    this.secure(partition);
    const view = new WebContentsView({
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        webviewTag: false,
        safeDialogs: true,
        spellcheck: false,
      },
    });
    view.setBackgroundColor("#ffffff");
    view.setVisible(false);
    view.setBounds({ x: 0, y: 0, ...DEFAULT_SIZE });
    win.contentView.addChildView(view);
    const page: Page = { view, console: [], error: null };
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
    const win = this.window();
    if (win && !win.isDestroyed()) win.contentView.removeChildView(page.view);
    if (!page.view.webContents.isDestroyed()) page.view.webContents.close();
    this.listener(threadId, null);
  }

  /** Closes every page; the window they were in has closed. */
  closeAll(): void {
    for (const id of [...this.pages.keys()]) this.close(id);
  }

  state(threadId: string): BrowserState | null {
    const page = this.pages.get(threadId);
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
    };
  }

  async navigate(threadId: string, navigation: BrowserNavigation, timeoutMs: number): Promise<void> {
    const page = this.page(threadId);
    const wc = page.view.webContents;
    let loading: Promise<void>;
    switch (navigation.kind) {
      case "url":
        if (!allowedBrowserUrl(navigation.url)) throw new Error(`The browser only opens http, https and file URLs, not ${navigation.url}.`);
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
    const outcome = loading.then(
      () => null,
      (err: { code?: string; errno?: number; message?: string }) => (err?.errno !== undefined && IGNORED_LOAD_ERRORS.has(err.errno) ? null : (err?.code ?? err?.message ?? String(err))),
    );
    if (timeoutMs <= 0) return;
    const failed = await Promise.race([outcome, new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
    if (failed) throw new Error(`The page didn't load: ${failed}.`);
  }

  async snapshot(threadId: string): Promise<string> {
    return (await this.helper(threadId, "snapshot")) as string;
  }

  async screenshot(threadId: string): Promise<BrowserScreenshot> {
    const wc = this.page(threadId).view.webContents;
    const viewport = (await this.helper(threadId, "viewport")) as { width: number; height: number };
    let image = await withTimeout(wc.capturePage(), CALL_TIMEOUT_MS, "Taking the screenshot");
    if (image.isEmpty()) throw new Error("The page couldn't be captured. Open the browser panel and try again.");
    // Captured in device pixels; scale to CSS pixels so a point in it is a point to click.
    if (image.getSize().width !== viewport.width) image = image.resize({ width: viewport.width, height: viewport.height, quality: "good" });
    const { width, height } = image.getSize();
    return { data: image.toJPEG(80).toString("base64"), mimeType: "image/jpeg", width, height };
  }

  async click(threadId: string, target: BrowserTarget): Promise<string> {
    const { x, y, what } = (await this.helper(threadId, "point", target)) as { x: number; y: number; what: string };
    const mouse = { x, y, button: "left", clickCount: 1 };
    await this.cdp(threadId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.cdp(threadId, "Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
    await this.cdp(threadId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
    return what;
  }

  async type(threadId: string, text: string, target: BrowserTarget | null, clear: boolean): Promise<string> {
    const what = (await this.helper(threadId, "focus", target, clear)) as string;
    if (text) await this.cdp(threadId, "Input.insertText", { text });
    else if (clear) await this.press(threadId, "Backspace");
    return what;
  }

  async press(threadId: string, key: string): Promise<void> {
    const params = keyEventParams(key);
    await this.cdp(threadId, "Input.dispatchKeyEvent", { type: params.text ? "keyDown" : "rawKeyDown", ...params });
    await this.cdp(threadId, "Input.dispatchKeyEvent", { type: "keyUp", ...params, text: undefined });
  }

  async scroll(threadId: string, dx: number, dy: number, target: BrowserTarget | null): Promise<string> {
    return (await this.helper(threadId, "scroll", target, dx, dy)) as string;
  }

  async evaluate(threadId: string, expression: string): Promise<string> {
    const wc = this.page(threadId).view.webContents;
    const value = await withTimeout(wc.executeJavaScript(expression, true), CALL_TIMEOUT_MS, "The expression");
    const json = value === undefined ? "undefined" : (JSON.stringify(value, null, 2) ?? String(value));
    return json.length > EVALUATE_LIMIT ? `${json.slice(0, EVALUATE_LIMIT)}… (${json.length} characters in all)` : json;
  }

  async waitFor(threadId: string, condition: { text?: string; selector?: string }, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        if (await this.helper(threadId, "has", condition)) return true;
      } catch (err) {
        // A bad selector won't get better; a page between documents will.
        if (err instanceof Error && /selector/.test(err.message)) throw err;
      }
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  consoleMessages(threadId: string, clear: boolean): string[] {
    const page = this.page(threadId);
    const lines = [...page.console];
    if (clear) page.console.length = 0;
    return lines;
  }

  place(threadId: string, rect: BrowserRect | null): void {
    const page = this.pages.get(threadId);
    const win = this.window();
    if (!page || !win || page.view.webContents.isDestroyed()) return;
    if (!rect) {
      const hadFocus = page.view.webContents.isFocused();
      page.view.setVisible(false);
      if (hadFocus) win.webContents.focus();
      return;
    }
    // Only one page shows at a time: the one in the thread on screen.
    for (const [id, other] of this.pages) if (id !== threadId) other.view.setVisible(false);
    // The renderer measures in CSS pixels, which the window's zoom scales.
    const zoom = win.webContents.getZoomFactor();
    page.view.setBounds({
      x: Math.round(rect.x * zoom),
      y: Math.round(rect.y * zoom),
      width: Math.max(1, Math.round(rect.width * zoom)),
      height: Math.max(1, Math.round(rect.height * zoom)),
    });
    page.view.setVisible(true);
  }

  private page(threadId: string): Page {
    const page = this.pages.get(threadId);
    if (!page || page.view.webContents.isDestroyed()) throw new Error("The thread has no browser page open.");
    return page;
  }

  /** Calls the page helper in its isolated world, installing it first if this document hasn't got it. */
  private async helper(threadId: string, method: string, ...args: unknown[]): Promise<unknown> {
    const wc = this.page(threadId).view.webContents;
    return withTimeout(wc.executeJavaScriptInIsolatedWorld(HELPER_WORLD, [{ code: pageCall(method, ...args) }], true), CALL_TIMEOUT_MS, "Reading the page");
  }

  /** Sends a DevTools protocol command to the page, attaching the debugger if it isn't. */
  private async cdp(threadId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const wc = this.page(threadId).view.webContents;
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
      if (page) pushConsole(page.console, `[dialog] ${params.type}: ${params.message ?? ""} (${params.type === "alert" || params.type === "beforeunload" ? "accepted" : "dismissed"} by nimis)`);
      void wc.debugger.sendCommand("Page.handleJavaScriptDialog", { accept: params.type === "alert" || params.type === "beforeunload" }).catch(() => {});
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
    wc.on("did-navigate", changed);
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
      if (allowedBrowserUrl(url) && !url.startsWith("file:")) void wc.loadURL(url).catch(() => {});
      return { action: "deny" };
    });
    // The page may only go to web pages (and files, when the agent or user opened one).
    const guard = (e: { preventDefault(): void }, url: string) => {
      if (!allowedBrowserUrl(url)) e.preventDefault();
    };
    wc.on("will-navigate", (e) => guard(e, e.url));
    wc.on("will-redirect", (e) => guard(e, e.url));
    wc.on("will-frame-navigate", (e) => guard(e, e.url));
    // beforeunload prompts would otherwise keep the page from closing.
    wc.on("will-prevent-unload", (e) => e.preventDefault());
  }

  /** Locks down a partition the first time a page uses it: no permissions, no downloads. */
  private secure(partition: string): void {
    if (this.securedPartitions.has(partition)) return;
    this.securedPartitions.add(partition);
    const ses = session.fromPartition(partition);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.on("will-download", (e) => e.preventDefault());
  }
}
