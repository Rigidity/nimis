import { expect, it, vi } from "vitest";

const { ipc, expose } = vi.hoisted(() => ({
  ipc: { on: vi.fn(), send: vi.fn() },
  expose: vi.fn(),
}));
vi.mock("electron", () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: expose } }));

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
