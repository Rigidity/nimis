import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import type { Rpc } from "@shared/rpc";
import { PrivateTraceGuard } from "./privateTrace";
import { installIncognitoWindow } from "./incognitoWindow";

const { handle, fromPartition, create, showMessageBox } = vi.hoisted(() => ({
  handle: vi.fn(), showMessageBox: vi.fn(), fromPartition: vi.fn(), create: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle }, dialog: { showMessageBox },
  session: { fromPartition, defaultSession: {} },
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      id: create.mock.calls.length + 1, mainFrame: {}, getOSProcessId: () => 901, isDestroyed: () => false, setWindowOpenHandler: vi.fn(),
    });
    constructor(options: unknown) { super(); create(options, this.webContents); }
    loadFile = vi.fn().mockResolvedValue(undefined);
    destroy() { this.emit("closed"); }
  },
}));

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
  const local = installIncognitoWindow(() => guard.recording);
  const host = new EventEmitter();
  const call = vi.fn().mockResolvedValue("ok");
  const rpc = { call } as unknown as Rpc;
  let ready = Promise.resolve();
  local.listen({ webContents: host } as BrowserWindow, () => ({ rpc, ready }));
  const mac = process.platform === "darwin";
  const handlers = Object.fromEntries(handle.mock.calls);
  const start = handlers["incognito:start"];
  const send = handlers["incognito:send"];
  function open() {
    host.emit("before-input-event", { preventDefault: vi.fn() }, {
      type: "keyDown", key: "N", shift: true, alt: false, meta: mac, control: !mac,
    });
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
  const local = installIncognitoWindow();
  const host = new EventEmitter();
  const rpc = { call: vi.fn().mockRejectedValue(new Error("synthetic")) } as unknown as Rpc;
  const mac = process.platform === "darwin";
  fromPartition.mockImplementation(() => Object.assign(new EventEmitter(), {
    isPersistent: () => false, clearData: vi.fn().mockResolvedValue(undefined),
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
  }));
  local.listen({ webContents: host } as BrowserWindow, () => ({ rpc, ready: Promise.resolve() }));
  host.emit("before-input-event", { preventDefault: vi.fn() }, {
    type: "keyDown", key: "N", shift: true, alt: false, meta: mac, control: !mac,
  });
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
