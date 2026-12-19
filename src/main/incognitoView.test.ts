import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import type { Rpc } from "@shared/rpc";
import { PrivateTraceGuard } from "./privateTrace";
import { installIncognito } from "./incognitoView";

const { handle, fromPartition, create, showMessageBox } = vi.hoisted(() => ({
  handle: vi.fn(), showMessageBox: vi.fn(), fromPartition: vi.fn(), create: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle }, dialog: { showMessageBox }, nativeTheme: { shouldUseDarkColors: false },
  session: { fromPartition, defaultSession: {} },
  WebContentsView: class {
    webContents = Object.assign(new EventEmitter(), {
      id: create.mock.calls.length + 1, mainFrame: {}, getOSProcessId: () => 901, setWindowOpenHandler: vi.fn(),
      destroyed: false, focused: false,
      isDestroyed() { return this.destroyed; },
      isFocused() { return this.focused; },
      focus() { this.focused = true; },
      close(this: EventEmitter & { destroyed: boolean }) {
        if (!this.destroyed) {
          this.destroyed = true;
          this.emit("destroyed");
        }
      },
      loadFile: vi.fn().mockResolvedValue(undefined),
    });
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    constructor(options: unknown) { create(options, this.webContents, this); }
  },
}));

/** The main window Incognito opens in. */
function mainWindow() {
  const children: unknown[] = [];
  const webContents = Object.assign(new EventEmitter(), { session: {}, focus: vi.fn(), send: vi.fn() });
  return Object.assign(new EventEmitter(), {
    webContents, children, size: [1400, 900], focused: true, destroyed: false,
    isDestroyed() { return this.destroyed; },
    isFocused() { return this.focused; },
    getContentSize() { return this.size; },
    contentView: {
      addChildView(view: unknown, index = children.length) {
        if (children.includes(view)) children.splice(children.indexOf(view), 1);
        children.splice(index, 0, view);
      },
      removeChildView(view: unknown) {
        if (children.includes(view)) children.splice(children.indexOf(view), 1);
      },
    },
  });
}

it("binds IPC only to the current isolated main frame and drops ownership on reload or crash", async () => {
  const profiles: ReturnType<typeof vi.fn>[] = [];
  fromPartition.mockImplementation(() => {
    const clearData = vi.fn().mockResolvedValue(undefined);
    profiles.push(clearData);
    return Object.assign(new EventEmitter(), {
      isPersistent: () => false, clearData, setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    });
  });
  const guard = new PrivateTraceGuard();
  const local = installIncognito(() => guard.recording);
  const win = mainWindow();
  const host = win.webContents;
  const call = vi.fn().mockResolvedValue("ok");
  const rpc = { call } as unknown as Rpc;
  let ready = Promise.resolve();
  local.listen(win as unknown as BrowserWindow);
  const mac = process.platform === "darwin";
  const handlers = Object.fromEntries(handle.mock.calls);
  const start = handlers["incognito:start"];
  const send = handlers["incognito:send"];
  // The shortcut goes to the main page, which asks for Incognito as its button does.
  const shortcut = { preventDefault: vi.fn() };
  host.emit("before-input-event", shortcut, { type: "keyDown", key: "N", shift: true, alt: false, meta: mac, control: !mac });
  expect(shortcut.preventDefault).toHaveBeenCalled();
  expect(host.send).toHaveBeenCalledExactlyOnceWith("nimis:incognito-shortcut");
  expect(create).not.toHaveBeenCalled();
  function open() {
    local.request(win as unknown as BrowserWindow, () => ({ rpc, ready }));
    return create.mock.calls.at(-1)!;
  }
  guard.step("record", local.traceBlocked());
  open();
  expect(create).not.toHaveBeenCalled();
  await local.trace(async () => "native done");
  open();
  expect(create).not.toHaveBeenCalled();
  guard.step("finished");
  showMessageBox.mockClear();
  for (const [index, reason] of ["reload", "renderer", "backend"].entries()) {
    const [options, sender] = open();
    expect(local.rendererPid()).toBe(901);
    expect(() => guard.step("record", local.traceBlocked())).toThrow(/unavailable/);
    await expect(local.trace(async () => "unsafe")).rejects.toThrow("unavailable");
    expect(options.webPreferences).toMatchObject({
      sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false, spellcheck: false,
    });
    expect(options.webPreferences.session.clearData).toBe(profiles[index]);
    const event = { sender, senderFrame: sender.mainFrame };
    expect(await start({ ...event, sender: host })).toBeNull();
    expect(await send({ sender, senderFrame: {} }, "no", [])).toBeNull();
    expect(await start(event)).toBe("ok");
    expect(await send(event, "hello", [], "home")).toBe("ok");
    if (reason === "reload") {
      sender.emit("did-finish-load");
      sender.emit("did-start-loading");
    } else if (reason === "renderer") sender.emit("render-process-gone");
    else local.backendExited(rpc);
    expect(profiles[index]).toHaveBeenCalledOnce();
    expect(await send(event, "late", [])).toBeNull();
    expect(call.mock.calls).toEqual([
      ["startIncognito", sender.id], ["sendIncognito", sender.id, "hello", [], "home"], ["closeIncognito", sender.id],
    ]);
    call.mockClear();
  }
  expect(new Set(fromPartition.mock.calls.map(([name]) => name)).size).toBe(3);

  // Cold startup or recovery can outlast the renderer that requested a session.
  let release!: () => void;
  ready = new Promise<void>(resolve => { release = resolve; });
  const [, early] = open();
  const cold = start({ sender: early, senderFrame: early.mainFrame });
  await new Promise(resolve => setImmediate(resolve));
  early.emit("render-process-gone");
  const [, next] = open();
  const waiting = start({ sender: next, senderFrame: next.mainFrame });
  await new Promise(resolve => setImmediate(resolve));
  expect(call).not.toHaveBeenCalled();
  release();
  expect(await cold).toBeNull();
  expect(await waiting).toBe("ok");
  expect(call.mock.calls).toEqual([["startIncognito", next.id]]);
  next.emit("render-process-gone");

  // Closing a second window before it starts must not erase the wait for the first.
  const [, first] = open();
  await start({ sender: first, senderFrame: first.mainFrame });
  let finish!: () => void;
  call.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  first.emit("render-process-gone");
  expect(() => guard.step("record", local.traceBlocked())).toThrow(/unavailable/);
  await expect(local.trace(async () => "unsafe")).rejects.toThrow("unavailable");
  const [, second] = open();
  second.emit("render-process-gone");
  const [, third] = open();
  const started = start({ sender: third, senderFrame: third.mainFrame });
  await new Promise(resolve => setImmediate(resolve));
  expect(call).not.toHaveBeenCalledWith("startIncognito", third.id);
  await expect(local.trace(async () => "unsafe")).rejects.toThrow("unavailable");
  finish();
  expect(await started).toBe("ok");
  third.emit("render-process-gone");
  await new Promise(resolve => setImmediate(resolve));
  expect(local.rendererPid()).toBeUndefined();
  const count = create.mock.calls.length;
  const trace = local.trace(async () => "done");
  open();
  expect(create).toHaveBeenCalledTimes(count);
  expect(showMessageBox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detail: expect.stringContaining("restart") }));
  expect(await trace).toBe("done");
  await expect(local.trace(async () => { throw new Error("interrupted"); })).rejects.toThrow("interrupted");
  open();
  expect(create).toHaveBeenCalledTimes(count);
  expect(showMessageBox).toHaveBeenCalledTimes(2);
});

it("keeps recording disabled after a failed close even when no window remains", async () => {
  const local = installIncognito();
  const host = mainWindow();
  const rpc = { call: vi.fn().mockRejectedValue(new Error("synthetic")) } as unknown as Rpc;
  const mac = process.platform === "darwin";
  fromPartition.mockImplementation(() => Object.assign(new EventEmitter(), {
    isPersistent: () => false, clearData: vi.fn().mockResolvedValue(undefined),
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
  }));
  local.request(host as unknown as BrowserWindow, () => ({ rpc, ready: Promise.resolve() }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const sender = create.mock.calls.at(-1)![1];
    await Object.fromEntries(handle.mock.calls)["incognito:start"]({ sender, senderFrame: sender.mainFrame });
    sender.emit("render-process-gone");
    await new Promise(resolve => setImmediate(resolve));
    expect(warn).toHaveBeenCalledWith("[nimis] Incognito cleanup failed.");
    expect(local.rendererPid()).toBeUndefined();
    await expect(local.trace(async () => "unsafe")).rejects.toThrow("unavailable");
  } finally {
    warn.mockRestore();
  }
});

it("covers the main window until it closes, and follows its size and stacking", async () => {
  create.mockClear();
  showMessageBox.mockClear();
  const profile = Object.assign(new EventEmitter(), {
    isPersistent: () => false, clearData: vi.fn().mockResolvedValue(undefined),
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
  });
  fromPartition.mockImplementation(() => profile);
  const changed = vi.fn();
  const local = installIncognito(() => false, changed);
  const win = mainWindow();
  const call = vi.fn().mockResolvedValue("ok");
  const backend = () => ({ rpc: { call } as unknown as Rpc, ready: Promise.resolve() });
  const close = handle.mock.calls.filter(([name]) => name === "incognito:close").at(-1)![1];
  const open = () => {
    local.request(win as unknown as BrowserWindow, backend);
    return create.mock.calls.at(-1)! as [{ webPreferences: { session: unknown } }, EventEmitter & {
      mainFrame: object; focused: boolean; isDestroyed(): boolean; emit(name: string, ...args: unknown[]): boolean;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
    }, { setBounds: ReturnType<typeof vi.fn> }];
  };

  const [options, wc, view] = open();
  expect(options.webPreferences.session).not.toBe(win.webContents.session);
  expect(win.children).toEqual([view]);
  expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1400, height: 900 });
  expect(wc.focused).toBe(true);
  expect(local.showing()).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
  // Its own session refuses permissions and downloads; the page can't open windows or navigate.
  expect(fromPartition).toHaveBeenLastCalledWith(expect.stringMatching(/^incognito-ui-/), { cache: false });
  expect(profile.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
  const answer = vi.fn();
  profile.setPermissionRequestHandler.mock.calls[0][0]({}, "media", answer);
  expect(answer).toHaveBeenCalledWith(false);
  const download = { preventDefault: vi.fn() };
  profile.emit("will-download", download);
  expect(download.preventDefault).toHaveBeenCalled();
  expect(wc.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: "deny" });
  const navigation = { preventDefault: vi.fn() };
  wc.emit("will-navigate", navigation);
  expect(navigation.preventDefault).toHaveBeenCalled();
  // The loaded page gets the window's focus.
  wc.focused = false;
  wc.emit("did-finish-load");
  expect(wc.focused).toBe(true);
  win.size = [1000, 700];
  win.emit("resize");
  expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1000, height: 700 });
  // The shortcut again, or the new thread button, returns to the open session.
  open();
  expect(create).toHaveBeenCalledTimes(1);
  // Switching back to the window, which hands its main page the keyboard, returns it to Incognito.
  wc.focused = false;
  win.emit("focus");
  expect(wc.focused).toBe(true);
  // Should the covered page get keys anyway, it takes none, nor do the menu's shortcuts through it.
  local.listen(win as unknown as BrowserWindow);
  wc.focused = false;
  const stray = { preventDefault: vi.fn() };
  win.webContents.emit("before-input-event", stray, { type: "keyDown", key: "w", code: "KeyW", shift: false, alt: false, meta: true, control: false });
  expect(stray.preventDefault).toHaveBeenCalled();
  expect(wc.focused).toBe(true);
  expect(win.webContents.send).not.toHaveBeenCalled();

  // Only the view's own main frame can close it.
  await close({ sender: win.webContents, senderFrame: {} });
  await close({ sender: wc, senderFrame: {} });
  expect(local.showing()).toBe(true);
  await close({ sender: wc, senderFrame: wc.mainFrame });
  expect(local.showing()).toBe(false);
  expect(win.children).toEqual([]);
  expect(wc.isDestroyed()).toBe(true);
  expect(win.webContents.focus).toHaveBeenCalled();
  expect(changed).toHaveBeenCalledTimes(2);
  win.emit("resize");
  expect(view.setBounds).toHaveBeenCalledTimes(2);

  // Command-W closes Incognito alone, never the main window behind it.
  const mac = process.platform === "darwin";
  const [, shortcut] = open();
  const keep = { preventDefault: vi.fn() };
  shortcut.emit("before-input-event", keep, { type: "keyDown", key: "w", code: "KeyW", shift: true, alt: false, meta: mac, control: !mac });
  expect(keep.preventDefault).not.toHaveBeenCalled();
  const closing = { preventDefault: vi.fn() };
  shortcut.emit("before-input-event", closing, { type: "keyDown", key: "w", code: "KeyW", shift: false, alt: false, meta: mac, control: !mac });
  expect(closing.preventDefault).toHaveBeenCalled();
  expect(shortcut.isDestroyed()).toBe(true);
  expect(win.children).toEqual([]);
  // On a layout without Latin letters, the key in W's place.
  const [, cyrillic] = open();
  cyrillic.emit("before-input-event", { preventDefault: vi.fn() }, { type: "keyDown", key: "ц", code: "KeyW", shift: false, alt: false, meta: mac, control: !mac });
  expect(cyrillic.isDestroyed()).toBe(true);

  // Closed, Incognito leaves the window's focus alone.
  const [, away] = open();
  away.emit("render-process-gone");
  away.focused = false;
  win.emit("focus");
  expect(away.focused).toBe(false);

  // A page that can't reach Nimis is dismissed instead of left stuck over the window.
  const [, third] = open();
  third.emit("preload-error");
  expect(third.isDestroyed()).toBe(true);
  expect(win.children).toEqual([]);
  expect(showMessageBox).toHaveBeenCalledExactlyOnceWith(win, expect.objectContaining({ detail: expect.stringContaining("couldn’t connect") }));
  await new Promise(resolve => setImmediate(resolve));
  expect(local.rendererPid()).toBeUndefined();

  // Closing the main window ends the session with it. The window is destroyed by then.
  const [, last, lastView] = open();
  win.destroyed = true;
  win.emit("closed");
  expect(last.isDestroyed()).toBe(true);
  expect(local.showing()).toBe(false);
  expect(win.children).toEqual([lastView]);
});
