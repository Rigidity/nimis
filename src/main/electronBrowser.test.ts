import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { ElectronBrowserHost } from "./electronBrowser";

const { fromPartition, createView } = vi.hoisted(() => ({ fromPartition: vi.fn(), createView: vi.fn() }));
vi.mock("electron", () => ({
  session: { fromPartition },
  WebContentsView: class {
    webContents = Object.assign(new EventEmitter(), {
      debugger: Object.assign(new EventEmitter(), { isAttached: () => false, attach: vi.fn(), sendCommand: vi.fn(async () => {}) }),
      setWindowOpenHandler: vi.fn(), loadURL: vi.fn(async () => {}), isDestroyed: () => false, isLoading: () => false,
      getURL: () => "", getTitle: () => "", navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    });
    setBackgroundColor = vi.fn();
    setVisible = vi.fn();
    setBounds = vi.fn();
    constructor(options: unknown) { createView(options); }
  },
}));

it("opens pages without Node, permissions or downloads, setting each profile up once", () => {
  const profile = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
  });
  fromPartition.mockReturnValue(profile);
  const window = { contentView: { addChildView: vi.fn() } };
  const host = new ElectronBrowserHost(() => window as never, vi.fn());
  host.open("one", "persist:app");
  host.open("two", "persist:app");
  expect(createView).toHaveBeenCalledTimes(2);
  for (const [{ webPreferences }] of createView.mock.calls) {
    expect(webPreferences).toMatchObject({ partition: "persist:app", contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true });
  }
  expect(fromPartition).toHaveBeenCalledExactlyOnceWith("persist:app");
  const answer = vi.fn();
  profile.setPermissionRequestHandler.mock.calls[0][0](null, "media", answer);
  expect(answer).toHaveBeenCalledExactlyOnceWith(false);
  expect(profile.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
  expect(profile.setDevicePermissionHandler.mock.calls[0][0]()).toBe(false);
  const preventDefault = vi.fn();
  profile.emit("will-download", { preventDefault });
  expect(preventDefault).toHaveBeenCalled();
});
