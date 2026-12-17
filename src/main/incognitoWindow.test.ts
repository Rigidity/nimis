import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import type { Rpc } from "@shared/rpc";
import { installIncognitoWindow } from "./incognitoWindow";

const { handle, fromPartition, create } = vi.hoisted(() => ({
  handle: vi.fn(), fromPartition: vi.fn(), create: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle },
  session: { fromPartition, defaultSession: {} },
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      id: create.mock.calls.length + 1, mainFrame: {}, isDestroyed: () => false, setWindowOpenHandler: vi.fn(),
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
  const local = installIncognitoWindow();
  const host = new EventEmitter();
  const call = vi.fn().mockResolvedValue("ok");
  const rpc = { call } as unknown as Rpc;
  local.listen({ webContents: host } as BrowserWindow, () => rpc);
  const mac = process.platform === "darwin";
  const handlers = Object.fromEntries(handle.mock.calls);
  const start = handlers["incognito:start"];
  const send = handlers["incognito:send"];
  for (const [index, reason] of ["reload", "renderer", "backend"].entries()) {
    host.emit("before-input-event", { preventDefault: vi.fn() }, {
      type: "keyDown", key: "N", shift: true, alt: false, meta: mac, control: !mac,
    });
    const [options, sender] = create.mock.calls[index];
    expect(options.webPreferences).toMatchObject({
      sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false, spellcheck: false,
    });
    expect(options.webPreferences.session.clearData).toBe(profiles[index]);
    const event = { sender, senderFrame: sender.mainFrame };
    expect(await start({ ...event, sender: host })).toBeNull();
    expect(await send({ sender, senderFrame: {} }, "no", [])).toBeNull();
    expect(await start(event)).toBe("ok");
    expect(await send(event, "hello", [])).toBe("ok");
    if (reason === "reload") {
      sender.emit("did-finish-load");
      sender.emit("did-start-loading");
    } else if (reason === "renderer") sender.emit("render-process-gone");
    else local.backendExited(rpc);
    expect(profiles[index]).toHaveBeenCalledOnce();
    expect(await send(event, "late", [])).toBeNull();
    expect(call.mock.calls).toEqual([
      ["startIncognito", sender.id], ["sendIncognito", sender.id, "hello", []], ["closeIncognito", sender.id],
    ]);
    call.mockClear();
  }
  expect(new Set(fromPartition.mock.calls.map(([name]) => name)).size).toBe(3);
});
