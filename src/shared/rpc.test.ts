import { describe, expect, it } from "vitest";
import { Rpc, type RpcChannel, type RpcMessage } from "./rpc";

/** Two ends of a channel that deliver asynchronously and clone what they carry, as a MessagePort does. */
function pair(): [RpcChannel, RpcChannel] {
  const receivers: ((m: unknown) => void)[] = [() => {}, () => {}];
  const end = (me: number): RpcChannel => ({
    send: (m: RpcMessage) => {
      const copy = structuredClone(m);
      setTimeout(() => receivers[1 - me](copy));
    },
    listen: (receive) => (receivers[me] = receive),
  });
  return [end(0), end(1)];
}

describe("Rpc", () => {
  it("answers calls with the handler's value, awaited", async () => {
    const [a, b] = pair();
    const caller = new Rpc(a);
    new Rpc(b, { add: (x: number, y: number) => x + y, later: async (s: string) => `${s}!` });
    expect(await caller.call("add", 2, 3)).toBe(5);
    expect(await caller.call("later", "hi")).toBe("hi!");
  });

  it("passes on a handler's error, thrown or rejected", async () => {
    const [a, b] = pair();
    const caller = new Rpc(a);
    new Rpc(b, {
      boom: () => {
        throw new Error("Thread not found.");
      },
      later: async () => Promise.reject(new Error("Nope.")),
    });
    await expect(caller.call("boom")).rejects.toThrow("Thread not found.");
    await expect(caller.call("later")).rejects.toThrow("Nope.");
    await expect(caller.call("missing")).rejects.toThrow("There's no call named missing.");
  });

  it("doesn't answer for an object's inherited names", async () => {
    const [a, b] = pair();
    const caller = new Rpc(a);
    new Rpc(b, {});
    await expect(caller.call("toString")).rejects.toThrow("There's no call named toString.");
  });

  it("calls both ways and delivers events", async () => {
    const [a, b] = pair();
    const heard: unknown[] = [];
    const one = new Rpc(a, { ping: () => "pong" }, (name, args) => heard.push([name, ...args]));
    const two = new Rpc(b, { ping: () => "pong too" });
    expect(await one.call("ping")).toBe("pong too");
    expect(await two.call("ping")).toBe("pong");
    two.emit("thread-updated", { id: "t1" });
    await new Promise((r) => setTimeout(r, 5));
    expect(heard).toEqual([["thread-updated", { id: "t1" }]]);
  });

  it("fails what's waiting, and what follows, once closed", async () => {
    const [a] = pair();
    const caller = new Rpc(a);
    const pending = caller.call("slow");
    caller.close("The backend stopped.");
    await expect(pending).rejects.toThrow("The backend stopped.");
    await expect(caller.call("again")).rejects.toThrow("The backend stopped.");
  });

  it("tells the caller when an answer can't be sent", async () => {
    const [a, b] = pair();
    const caller = new Rpc(a);
    new Rpc(b, { fn: () => () => 1 });
    await expect(caller.call("fn")).rejects.toThrow(/couldn't be sent/);
  });
});
