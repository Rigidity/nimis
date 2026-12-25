import type { BackendEvent, EventsAnswer, EventsHeld, NimisApi, StoredEvent } from "@shared/types";
import { createHandlers } from "../main/api";
import type { Backend } from "../main/backend";
import { timelineSync } from "../renderer/src/mergeEvents";

/** One run of nimis, as a page reaches it: `getEvents` stands in for an older one's. */
interface Nimis {
  backend: Backend;
  events: BackendEvent[];
  getEvents?: (id: string, held?: EventsHeld) => StoredEvent[] | EventsAnswer;
}

/** A page showing a thread, as on a phone: everything crosses as JSON, and events sent while its stream is down are lost. */
export function timelinePage(id: string, from: Nimis, { leaveOutOldOutput = false } = {}) {
  let source = from;
  let shown: StoredEvent[] = [];
  let heard = source.events.length;
  let down = false;
  const errors: unknown[] = [];
  let missing: unknown = null;
  let gaps: number[] = [];
  /** What each load was answered with, latest last. */
  const answers: (StoredEvent[] | EventsAnswer)[] = [];
  const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  const hear = () => {
    const news = source.events.slice(heard);
    heard = source.events.length;
    if (!down) for (const e of news) sync.onEvent(json(e));
  };
  const sync = timelineSync(id, {
    getEvents: (async (...args: [string, EventsHeld]) => {
      const getEvents = source.getEvents ?? createHandlers(source.backend, {} as never).getEvents;
      const answer = json((await getEvents(...json(args))) as StoredEvent[] | EventsAnswer);
      answers.push(answer);
      return answer;
    }) as NimisApi["getEvents"],
    leaveOutOldOutput,
    toolOutput: async (...args) => (await createHandlers(source.backend, {} as never).toolOutput(...args)) as string,
    setEvents: (events) => void (shown = events),
    loaded() {},
    missing: (err) => void (missing = err),
    gaps: (after) => void (gaps = after),
    onError: (err) => void errors.push(err),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    shown: () => (hear(), shown),
    errors,
    /** Why it says its history couldn't be loaded, or null. */
    missing: () => missing,
    /** The seqs it says events may be missing after. */
    gaps: () => gaps,
    answers,
    /** Opens a tool card whose output was left out. */
    fetchOutput: sync.loadOutput,
    async open() {
      hear();
      void sync.load();
      await settle();
    },
    drop() {
      hear();
      down = true;
    },
    /** The stream is back, perhaps to another run of nimis. `during` runs before the answer gets here. */
    async reconnect(to = source, during?: () => void) {
      hear();
      source = to;
      heard = source.events.length;
      down = false;
      sync.onEvent({ type: "resync" });
      during?.();
      hear();
      await settle();
    },
  };
}
