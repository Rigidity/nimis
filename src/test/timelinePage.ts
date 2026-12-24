import type { BackendEvent, EventsAnswer, EventsHeld, StoredEvent } from "@shared/types";
import { timelineSync } from "../renderer/src/mergeEvents";

type Source = { getEvents(id: string, held?: EventsHeld): StoredEvent[] | EventsAnswer };

/** A page showing a thread, as on a phone: everything crosses as JSON, and events sent while its stream is down are lost. */
export function timelinePage(id: string, from: { backend: Source; events: BackendEvent[] }) {
  let source = from;
  let shown: StoredEvent[] = [];
  let heard = source.events.length;
  let down = false;
  const errors: unknown[] = [];
  /** What each load was answered with, latest last. */
  const answers: (StoredEvent[] | EventsAnswer)[] = [];
  /** Holds the next answers back, as a slow connection would. */
  let gate: Promise<void> | undefined;
  const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  const hear = () => {
    const news = source.events.slice(heard);
    heard = source.events.length;
    if (!down) for (const e of news) sync.onEvent(json(e));
  };
  const sync = timelineSync(id, {
    async getEvents(held) {
      const answer = json(source.backend.getEvents(id, held && json(held)));
      answers.push(answer);
      await gate;
      return answer;
    },
    setEvents: (events) => void (shown = events),
    loaded() {},
    onError: (err) => void errors.push(err),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    shown: () => (hear(), shown),
    errors,
    answers,
    async open() {
      hear();
      sync.load();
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
      let arrive!: () => void;
      gate = new Promise((r) => (arrive = r));
      sync.onEvent({ type: "resync" });
      during?.();
      hear();
      arrive();
      gate = undefined;
      await settle();
    },
  };
}
