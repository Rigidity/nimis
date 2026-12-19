import { describe, expect, it, vi } from "vitest";
import type { BackendEvent, NimisApi } from "@shared/types";
import { bindApiCalls } from "@shared/apiCalls";
import { connectEvents, installHttpBridge, listenForCaptureLink, type EventStream, type EventsHost, RECONNECT_MS } from "./httpBridge";

class FakeStream implements EventStream {
  onmessage: EventStream["onmessage"] = null;
  onopen: EventStream["onopen"] = null;
  onerror: EventStream["onerror"] = null;
  readyState = 0;
  closed = false;
  private hellos: ((e: MessageEvent<string>) => void)[] = [];
  addEventListener(_type: "hello", listener: (e: MessageEvent<string>) => void) {
    this.hellos.push(listener);
  }
  /** The server's greeting, naming its run of nimis. */
  hello(instance: string) {
    for (const listener of this.hellos) listener(new MessageEvent("hello", { data: instance }));
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  /** A network error: the browser will reconnect by itself. */
  drop() {
    this.readyState = 0;
    this.onerror?.(new Event("error"));
  }
  /** An error answer: the browser gives up. */
  refuse() {
    this.readyState = 2;
    this.onerror?.(new Event("error"));
  }
  send(event: BackendEvent) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
  close() {
    this.closed = true;
  }
}

function setup(reach: Awaited<ReturnType<EventsHost["reach"]>>[]) {
  const streams: FakeStream[] = [];
  const delivered: BackendEvent[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const host: EventsHost = {
    open: () => {
      const s = new FakeStream();
      streams.push(s);
      return s;
    },
    deliver: (e) => delivered.push(e),
    reach: vi.fn(async () => reach.shift() ?? "down"),
    pair: vi.fn(),
    reload: vi.fn(),
    later: (fn, ms) => timers.push({ fn, ms }),
  };
  connectEvents(host);
  /** Runs the timers due now, and waits for what they start. */
  const tick = async () => {
    for (const t of timers.splice(0)) t.fn();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { host, streams, delivered, timers, tick };
}

describe("connectEvents", () => {
  it("reloads the page when the stream comes back from another run of nimis", async () => {
    const t = setup(["paired"]);
    t.streams[0].open();
    t.streams[0].hello("run-1");
    t.streams[0].refuse();
    await t.tick();
    t.streams[1].open();
    t.streams[1].hello("run-2");
    expect(t.host.reload).toHaveBeenCalledOnce();
  });

  it("doesn't reload when the stream comes back from the same run, even after the network dropped", () => {
    const t = setup([]);
    t.streams[0].open();
    t.streams[0].hello("run-1");
    t.streams[0].drop();
    t.streams[0].open();
    t.streams[0].hello("run-1");
    expect(t.host.reload).not.toHaveBeenCalled();
    expect(t.delivered.at(-1)).toEqual({ type: "resync" });
  });

  it("delivers events, and asks for a resync only when the stream comes back", () => {
    const t = setup([]);
    const [stream] = t.streams;
    stream.open();
    stream.send({ type: "thread-deleted", threadId: "a" });
    expect(t.delivered).toEqual([{ type: "events-connected" }, { type: "thread-deleted", threadId: "a" }]);
    stream.drop();
    stream.open();
    expect(t.delivered.at(-1)).toEqual({ type: "resync" });
    expect(t.delivered.filter((e) => e.type === "resync")).toHaveLength(1);
    // The browser handles a network error by itself.
    expect(t.timers).toEqual([]);
    expect(t.streams).toHaveLength(1);
  });

  it("checks back while nimis is gone, then reconnects and resyncs", async () => {
    const t = setup(["down", "paired"]);
    t.streams[0].open();
    t.streams[0].refuse();
    expect(t.streams[0].closed).toBe(true);
    expect(t.timers.map((x) => x.ms)).toEqual([RECONNECT_MS]);
    await t.tick(); // down: check again later
    expect(t.streams).toHaveLength(1);
    expect(t.timers).toHaveLength(1);
    await t.tick(); // paired: reconnect
    expect(t.streams).toHaveLength(2);
    t.streams[1].open();
    expect(t.delivered).toEqual([{ type: "events-connected" }, { type: "events-disconnected" }, { type: "resync" }]);
    expect(t.host.pair).not.toHaveBeenCalled();
  });

  it("resyncs when the stream failed before it first opened, since the first loads may have failed too", () => {
    const t = setup([]);
    t.streams[0].drop();
    t.streams[0].open();
    expect(t.delivered).toEqual([{ type: "events-disconnected" }, { type: "resync" }]);
  });

  it("goes to pairing when the device was revoked", async () => {
    const t = setup(["unpaired"]);
    t.streams[0].open();
    t.streams[0].refuse();
    await t.tick();
    expect(t.host.pair).toHaveBeenCalledOnce();
    expect(t.streams).toHaveLength(1);
    expect(t.timers).toEqual([]);
  });
});

it("opens capture once per fixed link, with no payload, on launch and in a reused tab", () => {
  const location = new URL("https://paired.example/#capture");
  const history = {
    state: { existing: true },
    replaceState: vi.fn((_state, _title, path) => { location.href = new URL(path, location).href; }),
  };
  const tab = Object.assign(new EventTarget(), { location, history });
  vi.stubGlobal("window", tab);
  try {
    const open = vi.fn();
    const off = listenForCaptureLink(open);
    expect(open.mock.calls).toEqual([[]]);
    expect(history.replaceState).toHaveBeenCalledWith(history.state, "", "/");
    const navigate = (path: string) => {
      location.href = new URL(path, location).href;
      tab.dispatchEvent(new Event("hashchange"));
    };
    for (const path of ["/", "/#other", "/#capture?text=test", "/?id=test#capture", "/other#capture"]) navigate(path);
    expect(open).toHaveBeenCalledOnce();
    navigate("/#capture");
    expect(open.mock.calls).toEqual([[], []]);
    expect(location.hash).toBe("");
    off();
    navigate("/#capture");
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("sends calendar connections, cancellations and disconnections to the paired Mac", async () => {
  const send = vi.fn(async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("window", {});
  vi.stubGlobal("EventSource", FakeStream);
  vi.stubGlobal("fetch", send);
  try {
    installHttpBridge();
    const api = window.nimis;
    const attempt = crypto.randomUUID();
    const input = { server: "calendar.invalid", accountId: "work", token: "fixture-private", confirmed: true as const };
    await api.connectAssistantCalendar("home", "primary", 0, attempt, input);
    await api.cancelAssistantCalendarConnection("primary", attempt);
    await api.disconnectAssistantCalendar("home", "primary", 1, "choice");
    const calls = send.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual(["/api/call/connectAssistantCalendar", "/api/call/cancelAssistantCalendarConnection", "/api/call/disconnectAssistantCalendar"]);
    expect(JSON.parse(String(calls[0][1].body))).toEqual(["home", "primary", 0, attempt, input]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("prompts for browser projects, forwards every other call by its own name and propagates errors", async () => {
  const prompt = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce("  ").mockReturnValueOnce("~/code/app");
  const post = vi.fn(async (url: string) => Response.json(url));
  vi.stubGlobal("window", { prompt });
  vi.stubGlobal("fetch", post);
  vi.stubGlobal("EventSource", FakeStream);
  try {
    installHttpBridge();
    post.mockClear();
    const api = window.nimis;
    // The preload test checks these same shared bindings against the backend's handlers.
    const names = Object.keys(bindApiCalls(async () => null));
    expect(Object.keys(api).sort()).toEqual([...names, "onEvent"].sort());

    expect(await api.addProject()).toBeNull();
    expect(await api.addProject()).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(await api.addProject()).toBe("/api/call/addProject");
    expect(JSON.parse(String((post.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual(["~/code/app"]);

    for (const name of names.filter((n) => n !== "addProject")) {
      const args = ["thread", { id: 1 }];
      expect(await Reflect.apply(api[name as keyof NimisApi], undefined, args)).toBe(`/api/call/${name}`);
      const [url, init] = post.mock.lastCall as unknown as [string, RequestInit];
      expect([url, JSON.parse(String(init.body))]).toEqual([`/api/call/${name}`, args]);
    }

    // Any error answer rejects the call. Which calls a device may make is tested in src/main/remote.test.ts.
    post.mockResolvedValueOnce(Response.json({ error: "Denied" }, { status: 403 }));
    await expect(api.listProjects()).rejects.toThrow("Denied");
  } finally {
    vi.unstubAllGlobals();
  }
});
