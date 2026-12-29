import { afterEach, describe, expect, it, vi } from "vitest";
import type { NimisApi } from "@shared/types";
import type { RpcMessage } from "@shared/rpc";
import { createHandlers } from "../main/api";

const { exposeInMainWorld, on, invoke } = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), on: vi.fn(), invoke: vi.fn() }));
vi.mock("electron", () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { on, invoke, send: vi.fn() } }));

describe("desktop actions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    exposeInMainWorld.mockClear();
    on.mockClear();
  });

  it.each([
    ["testWakeAlarm", ["darwin", "linux"]],
    ["viewLocalLink", ["darwin"]],
    ["revealLocalLink", ["linux"]],
    ["setReadingMusic", ["darwin", "linux"]],
  ])("offers %s only on %j", async (action, platforms) => {
    const offered: string[] = [];
    for (const platform of ["darwin", "linux", "win32"]) {
      vi.resetModules();
      exposeInMainWorld.mockClear();
      vi.stubGlobal("process", { ...process, platform });
      await import("./index");
      if (exposeInMainWorld.mock.calls.some(([name]) => name === action)) offered.push(platform);
    }
    expect(offered).toEqual(platforms);
  });

  it.each([
    ["darwin", "viewLocalLink", "nimis:view-local-link"],
    ["linux", "revealLocalLink", "nimis:reveal-local-link"],
  ])("sends a link clicked on %s through %s", async (platform, action, channel) => {
    vi.stubGlobal("process", { ...process, platform });
    await import("./index");
    exposeInMainWorld.mock.calls.find(([name]) => name === action)![1]("file:///a.png");
    expect(invoke).toHaveBeenLastCalledWith(channel, "file:///a.png");
  });
});

it("queues calls until the port arrives and forwards each handler by its own name", async () => {
  await import("./index");
  const api: NimisApi = exposeInMainWorld.mock.calls.find(([name]) => name === "nimisHost")![1];
  const handlers = createHandlers({} as never, {} as never);
  expect(Object.keys(api).sort()).toEqual([...Object.keys(handlers), "onEvent"].sort());

  const picked = api.addProject();
  const port = {
    onmessage: (_event: { data: RpcMessage }) => {},
    postMessage: vi.fn((message: RpcMessage) => {
      if (message.rpc === "call") port.onmessage({ data: { rpc: "reply", id: message.id, ok: true, value: message.name } });
    }),
  };
  on.mock.calls.find(([name]) => name === "nimis:port")![1]({ ports: [port] });
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "addProject", args: [] }));
  expect(await picked).toBe("addProject");

  for (const name of Object.keys(handlers)) {
    const args = ["thread", { id: 1 }];
    expect(await Reflect.apply(api[name as keyof NimisApi], undefined, args)).toBe(name);
    expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ name, args }));
  }

  const listener = vi.fn();
  const unsubscribe = api.onEvent(listener);
  const data: RpcMessage = { rpc: "event", name: "event", args: [{ type: "resync" }] };
  port.onmessage({ data });
  unsubscribe();
  port.onmessage({ data });
  expect(listener).toHaveBeenCalledExactlyOnceWith({ type: "resync" });
});
