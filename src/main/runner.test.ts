import { describe, expect, it, vi } from "vitest";
import { type AgentRunner, deferredRunner } from "./runner";

/** A runner that records the calls it gets. */
function recording() {
  const calls: string[] = [];
  const runner: AgentRunner = {
    send: (input) => void calls.push(`send ${input.text}`),
    interrupt: async () => void calls.push("interrupt"),
    readFile: async (path, maxBytes) => `${path} ${maxBytes}`,
    setPermissionMode: async (mode) => { calls.push(`mode ${mode}`); return mode; },
    setEffort: async () => {},
    setModel: async () => {},
    stopTask: async () => {},
    backgroundTask: async () => true,
    checkNotes: () => void calls.push("check notes"),
    stop: async () => void calls.push("stop"),
  };
  return { calls, runner };
}

const gate = () => {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => (open = resolve));
  return { ready, open };
};
const input = (text: string) => ({ text, images: [] });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("deferredRunner", () => {
  it("starts the session once ready, passing on what it was told meanwhile in order", async () => {
    const { ready, open } = gate();
    const { calls, runner } = recording();
    let readyToSteer = false;
    const make = vi.fn(() => ({ ...runner, get canSteer() { return readyToSteer; } }));
    const deferred = deferredRunner(ready, make, () => {});
    deferred.send(input("one"), "u1");
    void deferred.setPermissionMode("plan");
    deferred.send(input("two"), "u2");
    const file = deferred.readFile("/a.png", 9);
    await flush();
    expect(make).not.toHaveBeenCalled();
    expect(deferred.canSteer).toBe(false);
    open();
    await flush();
    expect(deferred.canSteer).toBe(false);
    readyToSteer = true;
    expect(deferred.canSteer).toBe(true);
    expect(calls).toEqual(["send one", "mode plan", "send two"]);
    expect(await deferred.backgroundTask("t")).toBe(true);
    expect(await file).toBe("/a.png 9");
    deferred.checkNotes!();
    expect(calls.at(-1)).toBe("check notes");
    await deferred.stop();
    expect(deferred.canSteer).toBe(false);
    expect(calls.at(-1)).toBe("stop");
  });

  it("never starts a session stopped before it was ready, and reports the exit as a session would", async () => {
    const { ready, open } = gate();
    const make = vi.fn(() => recording().runner);
    const onExit = vi.fn();
    const deferred = deferredRunner(ready, make, onExit);
    deferred.send(input("one"), "u1");
    const stopped = deferred.stop();
    open();
    await stopped;
    await flush();
    expect(make).not.toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledWith(null);
    expect(await deferred.backgroundTask("t")).toBe(false);
  });

  it("starts the session even if waiting failed, and reports a session that couldn't be made", async () => {
    const onExit = vi.fn();
    const deferred = deferredRunner(Promise.reject(new Error("sweep failed")), () => {
      throw new Error("no agent");
    }, onExit);
    deferred.send(input("one"), "u1");
    await flush();
    expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ message: "no agent" }));
    await expect(deferred.stop()).resolves.toBeUndefined();
  });
});
