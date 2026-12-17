import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { installCaptureShortcut } from "./captureShortcut";
import { expect, it, vi } from "vitest";

const { ipc, expose, register, unregister, handle, once } = vi.hoisted(() => ({
  ipc: { on: vi.fn(), send: vi.fn() },
  expose: vi.fn(), register: vi.fn(), unregister: vi.fn(), handle: vi.fn(), once: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcRenderer: ipc, contextBridge: { exposeInMainWorld: expose },
  app: { once }, ipcMain: { handle }, globalShortcut: { register, unregister },
}));

it("delivers a shortcut that created the window once the renderer subscribes", async () => {
  await import("../preload/index");
  const shortcut = ipc.on.mock.calls.find(([name]) => name === "nimis:quick-capture")![1];
  const subscribe = expose.mock.calls.find(([name]) => name === "onQuickCapture")![1];
  const open = vi.fn();
  shortcut();
  const off = subscribe(open);
  expect(open).toHaveBeenCalledOnce();
  shortcut();
  expect(open).toHaveBeenCalledTimes(2);
  off();
  shortcut();
  expect(open).toHaveBeenCalledTimes(2);
  const next = vi.fn();
  subscribe(next);
  expect(next).toHaveBeenCalledOnce();
});

it("opens after initial loading, immediately on restore, and releases only a registered shortcut", () => {
  const page = Object.assign(new EventEmitter(), {
    isLoadingMainFrame: vi.fn().mockReturnValueOnce(true), isDestroyed: () => false, send: vi.fn(),
  });
  const show = vi.fn(() => page as unknown as WebContents);
  register.mockReturnValueOnce(false).mockReturnValueOnce(true);
  installCaptureShortcut(show);
  expect(handle.mock.calls[0][1]()).toBe(false);
  expect(once).not.toHaveBeenCalled();
  installCaptureShortcut(show);
  expect(handle.mock.calls[1][1]()).toBe(true);
  const [key, press] = register.mock.calls[1];
  expect(key).toBe("CommandOrControl+Shift+J");
  press();
  expect(page.send).not.toHaveBeenCalled();
  page.emit("did-finish-load");
  expect(page.send).toHaveBeenCalledWith("nimis:quick-capture");
  press();
  expect(page.send).toHaveBeenCalledTimes(2);
  expect(show).toHaveBeenCalledTimes(2);
  expect(once.mock.calls[0][0]).toBe("will-quit");
  once.mock.calls[0][1]();
  expect(unregister).toHaveBeenCalledWith(key);
});
