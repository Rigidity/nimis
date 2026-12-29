import { LINKED_ANSWER_UNCONFIRMED, type DesktopAction } from "@shared/desktop";
import { bindApiCalls } from "@shared/apiCalls";
import { type SentEvent, unpackPartial } from "@shared/partialDelta";
import type { BackendEvent, NimisApi } from "@shared/types";
import { UNREACHABLE } from "./errors";
import { forgetThemeImages } from "./themeImage";

/**
 * `window.nimis` for the browser sandbox (src/sandbox/server.ts) and for remote access from a paired
 * device (src/main/remote.ts). The Electron app gets the same API from its preload script over IPC;
 * this one goes over HTTP and server-sent events.
 */
/** How often to check whether nimis is back, once the event stream has given up. */
export const RECONNECT_MS = 5_000;

/** The part of an EventSource connectEvents uses. */
export interface EventStream {
  onmessage: ((e: MessageEvent<string>) => void) | null;
  onopen: ((e: Event) => void) | null;
  onerror: ((e: Event) => void) | null;
  readonly readyState: number;
  addEventListener(type: "hello", listener: (e: MessageEvent<string>) => void): void;
  close(): void;
}

/** What connectEvents needs from the page; tests stand in for it. */
export interface EventsHost {
  open(): EventStream;
  deliver(event: BackendEvent): void;
  /** Whether nimis answers this device now: as a paired device, as one that isn't (revoked), or not at all. */
  reach(): Promise<"paired" | "unpaired" | "down">;
  /** Goes to the pairing page. */
  pair(): void;
  /** Loads the page again, for the code of a relaunched or restarted nimis. */
  reload(): void;
  later(fn: () => void, ms: number): void;
}

/** EventSource.CLOSED, which isn't defined outside a browser. */
const CLOSED = 2;

/**
 * Delivers the backend's events. Events sent while the stream was down (a phone asleep, a server
 * restart) are lost, and with them maybe an approval, so when it comes back a `resync` event tells the
 * page to load everything again, keeping what's typed in it. The browser reconnects by itself after a
 * network error; a stream answered with an error (a revoked device, a proxy whose nimis is gone) closes
 * for good, so this checks every few seconds until nimis answers, then reconnects, or goes to pairing
 * if this device isn't paired any more. Coming back to another run of nimis (relaunched, perhaps into
 * another build), it reloads the page, to run that build's code.
 *
 * `leave` is for when the user goes to another page: a browser may keep this one in memory with its
 * stream open, and allows only six connections to an address, so a few of those would leave none.
 * `back` is for when it's shown again. It catches up like any other lost connection.
 */
export function connectEvents(host: EventsHost): { leave(): void; back(): void } {
  // Whether the stream failed since it was last open, so events (or, before it ever opened, the
  // page's first loads) may have been missed.
  let missed = false;
  // The run of nimis the stream first greeted this page from (see INSTANCE in src/main/httpApi.ts).
  let instance: string | null = null;
  // A new stream starts each thread's text whole, so what an earlier one left here is replaced.
  const texts = new Map<string, string>();
  let current: EventStream;
  /** How often the page was left, so a check from before that doesn't open a second stream. */
  let left = 0;
  const lost = () => {
    if (!missed) host.deliver({ type: "events-disconnected" });
    missed = true;
  };
  const check = async () => {
    const before = left;
    const reached = await host.reach();
    if (before !== left) return;
    if (reached === "paired") connect();
    else if (reached === "unpaired") host.pair();
    else checkLater();
  };
  const checkLater = () => {
    const before = left;
    host.later(() => before === left && void check(), RECONNECT_MS);
  };
  const connect = () => {
    const source = host.open();
    current = source;
    source.onmessage = (e) => host.deliver(unpackPartial(texts, JSON.parse(e.data) as SentEvent));
    // Another run answers after a relaunch or restart, maybe of another build, which this page's code may not match.
    source.addEventListener("hello", (e) => {
      if (instance !== null && e.data !== instance) host.reload();
      instance = e.data;
    });
    source.onopen = () => {
      host.deliver({ type: missed ? "resync" : "events-connected" });
      missed = false;
    };
    source.onerror = () => {
      lost();
      if (source.readyState !== CLOSED) return;
      source.close();
      checkLater();
    };
  };
  connect();
  return {
    // Without a word to the page: changing it as it's left can make Chrome discard it rather than keep it.
    leave() {
      left++;
      current.close();
    },
    back() {
      lost();
      void check();
    },
  };
}

let installed = false;
let connected = false;

/** The stream can open before React subscribes. Desktop IPC is ready from launch. */
export const eventsConnected = () => !installed || connected;

/** Whether window.nimis is this HTTP bridge (the sandbox, or a paired device) rather than the desktop app's IPC. */
export const viaHttp = () => installed;

/** One request to a window.nimis handler: its arguments as a JSON array. */
function post(name: string, args: unknown[]): Promise<Response> {
  return fetch(`/api/call/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
}

/** What a call that sends or starts something says when its answer never came: it may have gone through, so sending it again could do it twice. */
const UNCONFIRMED: Partial<Record<string, string>> = {
  sendMessage: "Delivery unconfirmed. Check the thread before sending again.",
  resendMessage: "Delivery unconfirmed. Check the thread before sending again.",
  createThread: "Couldn't confirm the thread started. Check the thread list before trying again.",
  askSideChat: "Delivery unconfirmed. Check the side chat before sending again.",
  runScheduleNow: "Couldn't confirm it ran. Check its thread before running it again.",
  createSchedule: "Couldn't confirm the schedule was created. Check the list before trying again.",
  // Templates and roles.
  createTemplate: "Couldn't confirm it was created. Check the list before trying again.",
  createAssistant: "Couldn't confirm the assistant was created. Check the list before trying again.",
  startNewSession: "Couldn't confirm the new session started. Check the assistant before trying again.",
};

/** An open page finds its device isn't paired any more: it drops the background image it kept, and asks to pair again. */
function pairAgain(): void {
  forgetThemeImages();
  // In this page's place, or Back would return here only to be sent there again.
  window.location.replace("/pair");
}

export function installHttpBridge(): void {
  installed = true;
  // The response type is whatever the named handler returns; NimisApi types the callers.
  async function call<T>(name: string, ...args: unknown[]): Promise<T> {
    let res: Response, body;
    try {
      res = await post(name, args);
      body = await res.json();
    } catch {
      // Every answer from Nimis is JSON. Without one, the connection failed or a proxy in between answered.
      if (name === "desktop" && (args[0] as DesktopAction)?.op === "answerLinked") throw new Error(LINKED_ANSWER_UNCONFIRMED);
      throw new Error(UNCONFIRMED[name] ?? UNREACHABLE);
    }
    // Remote access, from a device that was revoked (or never paired): pair it again.
    if (res.status === 401 && body?.unpaired) pairAgain();
    if (!res.ok) throw new Error(body?.error ?? `${name} failed (${res.status})`);
    return body as T;
  }

  const listeners = new Set<(event: BackendEvent) => void>();
  const events = connectEvents({
    open: () => new EventSource("/api/events"),
    deliver: (event) => {
      if (event.type === "events-connected" || event.type === "resync") connected = true;
      if (event.type === "events-disconnected") connected = false;
      for (const listener of listeners) listener(event);
    },
    async reach() {
      try {
        const res = await post("getSettings", []);
        return res.ok ? "paired" : res.status === 401 ? "unpaired" : "down";
      } catch {
        return "down";
      }
    },
    pair: pairAgain,
    reload: () => window.location.reload(),
    later: (fn, ms) => setTimeout(fn, ms),
  });
  // Not when the tab is only hidden: pagehide is for going to another page, or closing this one.
  window.addEventListener("pagehide", events.leave);
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) events.back();
  });

  const api: NimisApi = {
    ...bindApiCalls(call),
    // There's no folder dialog to show here, so the path is typed (or a thread adds it with its add_project tool).
    async addProject() {
      const path = window.prompt("The full path of a git repository on the computer running Nimis (like ~/code/app):");
      return path?.trim() ? call("addProject", path) : null;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  window.nimis = api;
}
