import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { ElectronBrowserHost } from "./electronBrowser";

const { fromPartition, createView, shared } = vi.hoisted(() => ({
  fromPartition: vi.fn(), createView: vi.fn(), shared: { clearData: vi.fn() },
}));
vi.mock("electron", () => ({
  session: { fromPartition, defaultSession: shared },
  WebContentsView: class {
    webContents = new EventEmitter();
    constructor(options: unknown) { createView(options, this.webContents); }
  },
}));

function profile() {
  return Object.assign(new EventEmitter(), {
    isPersistent: () => false,
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
    clearData: vi.fn(), closeAllConnections: vi.fn(), clearAuthCache: vi.fn(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fromPartition.mockImplementation(profile);
  createView.mockImplementation((_, wc) => {
    let destroyed = false;
    Object.assign(wc, {
      setWindowOpenHandler: vi.fn(), loadURL: vi.fn().mockResolvedValue(undefined), isDestroyed: () => destroyed,
      close: vi.fn(() => { destroyed = true; wc.emit("destroyed"); }),
    });
  });
});

it("keeps temporary views apart from normal inspection and clears each memory partition on backend exit", async () => {
  const listener = vi.fn();
  const host = new ElectronBrowserHost(() => null, listener);
  await host.openTemporary("one");
  await host.openTemporary("two");
  expect(host.state("one")).toBeNull();
  expect(listener).not.toHaveBeenCalled();
  expect(fromPartition.mock.calls[0][0]).not.toBe(fromPartition.mock.calls[1][0]);
  for (const [partition, options] of fromPartition.mock.calls) {
    expect(partition).toMatch(/^nimis-temporary-/);
    expect(options).toEqual({ cache: false });
  }
  for (const [i, [options, wc]] of createView.mock.calls.entries()) {
    const ses = fromPartition.mock.results[i].value;
    expect(options.webPreferences.session).toBe(ses);
    expect(options.webPreferences).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false });
    expect(wc.loadURL).toHaveBeenCalledWith("about:blank");
    expect(ses.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
    const preventDefault = vi.fn();
    ses.emit("will-download", { preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  }
  host.close("one");
  expect(createView.mock.calls[0][1].close).not.toHaveBeenCalled();
  await host.closeTemporary("one");
  expect(fromPartition.mock.results[1].value.clearData).not.toHaveBeenCalled();
  host.closeTemporaryPages();
  await vi.waitFor(() => expect(fromPartition.mock.results[1].value.clearData).toHaveBeenCalledOnce());
  for (const [i, [, wc]] of createView.mock.calls.entries()) {
    const ses = fromPartition.mock.results[i].value;
    expect(wc.close).toHaveBeenCalledOnce();
    expect(ses.closeAllConnections).toHaveBeenCalledOnce();
    expect(ses.clearAuthCache).toHaveBeenCalledOnce();
    expect(ses.clearData).toHaveBeenCalledOnce();
  }
  expect(shared.clearData).not.toHaveBeenCalled();
  expect(listener).not.toHaveBeenCalled();
});

it("refuses shared and persistent profiles without modifying either", async () => {
  const host = new ElectronBrowserHost(() => null, vi.fn());
  for (const ses of [shared, { ...profile(), isPersistent: () => true }]) {
    fromPartition.mockReturnValueOnce(ses);
    await expect(host.openTemporary("one")).rejects.toThrow("unavailable");
    await host.closeTemporary("one");
    expect(ses.clearData).not.toHaveBeenCalled();
  }
  expect(createView).not.toHaveBeenCalled();
});

it("clears a partially opened profile and retains failed cleanup for another attempt", async () => {
  const host = new ElectronBrowserHost(() => null, vi.fn());
  const ses = profile();
  fromPartition.mockReturnValueOnce(ses);
  createView.mockImplementationOnce(() => { throw new Error("failed to create view"); });
  ses.clearData.mockRejectedValueOnce(new Error("failed to clear data"));
  await expect(host.openTemporary("one")).rejects.toThrow("cleanup failed");
  await expect(host.openTemporary("one")).rejects.toThrow("unavailable");
  await host.closeTemporary("one");
  expect(ses.clearData).toHaveBeenCalledTimes(2);
});

it("reuses a live view but reopens with fresh state after the window closes", async () => {
  const host = new ElectronBrowserHost(() => null, vi.fn());
  await host.openTemporary("same");
  await host.openTemporary("same");
  expect(createView).toHaveBeenCalledOnce();
  host.closeAll();
  await host.openTemporary("same");
  expect(createView).toHaveBeenCalledTimes(2);
  expect(fromPartition.mock.calls[0][0]).not.toBe(fromPartition.mock.calls[1][0]);
  expect(fromPartition.mock.results[0].value.clearData).toHaveBeenCalledOnce();
  await host.closeTemporary("same");
});

it("cancels a window reopen if the backend exits while the old profile is clearing", async () => {
  const host = new ElectronBrowserHost(() => null, vi.fn());
  await host.openTemporary("same");
  let finish!: () => void;
  const clearing = new Promise<void>((done) => { finish = done; });
  fromPartition.mock.results[0].value.clearData.mockReturnValueOnce(clearing);
  host.closeAll();
  const reopening = host.openTemporary("same");
  host.closeTemporaryPages();
  finish();
  await expect(reopening).rejects.toThrow("unavailable");
  expect(fromPartition).toHaveBeenCalledOnce();
  expect(createView).toHaveBeenCalledOnce();
});

it("does not reuse a live view after teardown fails and allows a cleanup retry", async () => {
  const host = new ElectronBrowserHost(() => null, vi.fn());
  await host.openTemporary("one");
  const wc = createView.mock.calls[0][1];
  wc.close.mockImplementationOnce(() => { throw new Error("could not close"); });
  await expect(host.closeTemporary("one")).rejects.toThrow("cleanup failed");
  expect(wc.isDestroyed()).toBe(false);
  await expect(host.openTemporary("one")).rejects.toThrow("unavailable");
  await host.closeTemporary("one");
  expect(wc.isDestroyed()).toBe(true);
  expect(fromPartition.mock.results[0].value.clearData).toHaveBeenCalledOnce();
});
