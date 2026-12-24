import { describe, expect, it, vi } from "vitest";
import type { BackendEvent, NimisApi } from "@shared/types";
import { bindApiCalls } from "@shared/apiCalls";
import { UNREACHABLE } from "./errors";
import { connectEvents, installHttpBridge, type EventStream, type EventsHost, RECONNECT_MS } from "./httpBridge";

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
  const page = connectEvents(host);
  /** Runs the timers due now, and waits for what they start. */
  const tick = async () => {
    for (const t of timers.splice(0)) t.fn();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { host, streams, delivered, timers, tick, ...page };
}

describe("connectEvents", () => {
  it("puts streaming text sent in pieces back together, across streams too", () => {
    const t = setup([]);
    const texts = () => t.delivered.flatMap((e) => (e.type === "thread-partial" ? [e.text] : []));
    const piece = { type: "thread-partial", threadId: "t" } as const;
    t.streams[0].open();
    t.streams[0].send({ ...piece, text: "One" });
    t.streams[0].send({ ...piece, text: " two", added: true } as BackendEvent);
    // The browser reconnects by itself, and the server starts whole again.
    t.streams[0].drop();
    t.streams[0].open();
    t.streams[0].send({ ...piece, text: "One two three" });
    t.streams[0].send({ ...piece, text: " four", added: true } as BackendEvent);
    expect(texts()).toEqual(["One", "One two", "One two three", "One two three four"]);
  });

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

  it("closes its stream each time the page is left, and catches up once each time it's back", async () => {
    const t = setup(Array(10).fill("paired"));
    t.streams[0].open();
    for (let i = 1; i <= 10; i++) {
      const before = t.delivered.length;
      t.leave();
      expect(t.streams.every((s) => s.closed)).toBe(true);
      expect(t.delivered).toHaveLength(before); // see leave
      t.back();
      await t.tick();
      expect(t.streams).toHaveLength(i + 1);
      t.streams[i].open();
    }
    expect(t.delivered).toEqual([{ type: "events-connected" }, ...Array(10).fill([{ type: "events-disconnected" }, { type: "resync" }]).flat()]);
    expect(t.streams.at(-1)!.closed).toBe(false);
    expect(t.timers).toEqual([]);
  });

  it("starts streaming text whole again after coming back", async () => {
    const t = setup(["paired"]);
    const piece = { type: "thread-partial", threadId: "t" } as const;
    t.streams[0].open();
    t.streams[0].send({ ...piece, text: "One" });
    t.leave();
    t.back();
    await t.tick();
    t.streams[1].open();
    t.streams[1].send({ ...piece, text: "One two" });
    t.streams[1].send({ ...piece, text: " three", added: true } as BackendEvent);
    expect(t.delivered.flatMap((e) => (e.type === "thread-partial" ? [e.text] : []))).toEqual(["One", "One two", "One two three"]);
  });

  it("goes to pairing right away when the pairing ended while the page was left", async () => {
    const t = setup(["unpaired"]);
    t.streams[0].open();
    t.leave();
    t.back();
    await t.tick();
    expect(t.host.pair).toHaveBeenCalledOnce();
    expect(t.streams).toHaveLength(1);
  });

  it("checks back when nimis can't be reached on return, and reloads for another run", async () => {
    const t = setup(["down", "paired"]);
    t.streams[0].open();
    t.streams[0].hello("run-1");
    t.leave();
    t.back();
    await t.tick();
    expect(t.timers.map((x) => x.ms)).toEqual([RECONNECT_MS]);
    await t.tick();
    t.streams[1].open();
    t.streams[1].hello("run-2");
    expect(t.host.reload).toHaveBeenCalledOnce();
  });

  it("opens only one stream when it was already waiting to check back, or checking, as the page was left", async () => {
    const waiting = setup(["paired", "paired"]);
    waiting.streams[0].refuse();
    waiting.leave();
    waiting.back();
    await waiting.tick();
    expect(waiting.streams).toHaveLength(2);

    const checking = setup([]);
    const answers: ((reached: "paired") => void)[] = [];
    checking.host.reach = () => new Promise((answer) => answers.push(answer));
    checking.streams[0].refuse();
    await checking.tick();
    checking.leave();
    answers[0]("paired");
    await checking.tick();
    expect(checking.streams).toHaveLength(1); // not while it's away
    checking.back();
    answers[1]("paired");
    await checking.tick();
    expect(checking.streams).toHaveLength(2);
  });
});

it("closes the stream when the page is left, not when it's hidden, and reconnects only a page kept in memory", async () => {
  const streams: FakeStream[] = [];
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  vi.stubGlobal("EventSource", class extends FakeStream {
    constructor() {
      super();
      streams.push(this);
    }
  });
  vi.stubGlobal("fetch", async () => Response.json({}));
  const shown = (persisted: boolean) => page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  try {
    installHttpBridge();
    shown(false); // the first load
    for (const type of ["visibilitychange", "blur", "freeze"]) page.dispatchEvent(new Event(type));
    await new Promise((r) => setTimeout(r, 0));
    expect(streams.map((s) => s.closed)).toEqual([false]);
    page.dispatchEvent(new Event("pagehide"));
    expect(streams.map((s) => s.closed)).toEqual([true]);
    shown(true);
    await vi.waitFor(() => expect(streams.map((s) => s.closed)).toEqual([true, false]));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("sends calendar connections, cancellations and disconnections to the paired Mac", async () => {
  const send = vi.fn(async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("window", new EventTarget());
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
  vi.stubGlobal("window", Object.assign(new EventTarget(), { prompt }));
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
    // Nothing answered, or something other than nimis did.
    post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(api.listProjects()).rejects.toThrow(UNREACHABLE);
    post.mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }));
    await expect(api.listProjects()).rejects.toThrow(UNREACHABLE);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("drops its background image and pairs again when nimis says it's unpaired", async () => {
  const replace = vi.fn();
  const deleteDatabase = vi.fn();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { replace } }));
  vi.stubGlobal("indexedDB", { deleteDatabase });
  let stream!: FakeStream;
  vi.stubGlobal("EventSource", class extends FakeStream {
    constructor() {
      super();
      stream = this;
    }
  });
  vi.stubGlobal("fetch", async () => Response.json({ error: "Pair this device.", unpaired: true }, { status: 401 }));
  try {
    installHttpBridge();
    await expect(window.nimis.getSettings()).rejects.toThrow("Pair this device.");
    expect(deleteDatabase).toHaveBeenCalledWith("nimis-theme-images");
    expect(replace).toHaveBeenCalledWith("/pair");
    // The event stream finds out the same way.
    deleteDatabase.mockClear();
    vi.useFakeTimers();
    stream.refuse();
    await vi.advanceTimersByTimeAsync(RECONNECT_MS);
    expect(deleteDatabase).toHaveBeenCalledWith("nimis-theme-images");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("says a send may have gone through when its answer is lost, but not when it's refused", async () => {
  const post = vi.fn(async (): Promise<Response> => { throw new TypeError("Failed to fetch"); });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", post);
  vi.stubGlobal("EventSource", FakeStream);
  try {
    installHttpBridge();
    const api = window.nimis;
    await expect(api.sendMessage("t", "hello")).rejects.toThrow("Delivery unconfirmed. Check the thread before sending again.");
    await expect(api.createThread({} as never)).rejects.toThrow("Couldn't confirm the thread started.");
    await expect(api.askSideChat("t", "why?")).rejects.toThrow("Delivery unconfirmed. Check the side chat before sending again.");
    await expect(api.runScheduleNow("s")).rejects.toThrow("Couldn't confirm it ran.");
    await expect(api.createSchedule({} as never)).rejects.toThrow("Couldn't confirm the schedule was created.");
    await expect(api.createTemplate({} as never)).rejects.toThrow("Couldn't confirm it was created.");
    await expect(api.createAssistant({} as never)).rejects.toThrow("Couldn't confirm the assistant was created.");
    await expect(api.startNewSession("a")).rejects.toThrow("Couldn't confirm the new session started.");
    await expect(api.editBead("p", {} as never)).rejects.toThrow("Couldn't confirm the task was saved.");
    await expect(api.listProjects()).rejects.toThrow(UNREACHABLE);
    // Cut off partway through the answer.
    post.mockResolvedValueOnce(new Response("{", { status: 200 }));
    await expect(api.sendMessage("t", "hello")).rejects.toThrow("Delivery unconfirmed.");
    post.mockResolvedValueOnce(Response.json({ error: "The thread was deleted." }, { status: 400 }));
    await expect(api.sendMessage("t", "hello")).rejects.toThrow("The thread was deleted.");
  } finally {
    vi.unstubAllGlobals();
  }
});
