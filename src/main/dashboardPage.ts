import type { LatestReply } from "@shared/dashboardPage";
import { replyText } from "@shared/types";
import type { Store } from "./db";

/** Where the last look is kept, in the settings table, so the user's devices share it. */
const LOOK = "dashboardLook";

/** Looks closer together than this are one visit: putting the phone down for a minute doesn't clear what's done. */
export const SAME_VISIT_MS = 30 * 60_000;
/** How far back "done" goes on the first visit ever. */
export const FIRST_VISIT_MS = 24 * 3_600_000;

interface Look {
  /** When the user was last seen looking. */
  at: number;
  /** When they were last seen looking before this visit. */
  since: number;
}

/** The look at `now`, following `last`: part of the same visit, or the start of another. */
export function nextLook(last: Look | null, now: number): Look {
  if (!last) return { at: now, since: now - FIRST_VISIT_MS };
  // Also when the clock went back.
  if (now - last.at < SAME_VISIT_MS) return { at: now, since: Math.min(last.since, now) };
  return { at: now, since: last.at };
}

/** When the user last looked before this visit. Remembers this look too if they're `looking`. */
export function lastLook(store: Pick<Store, "getValue" | "setSetting">, looking: boolean, now: number): number {
  const look = nextLook(store.getValue<Look>(LOOK), now);
  if (looking) store.setSetting(LOOK, look);
  return look.since;
}

/** See NimisApi.latestReply. */
export function latestReply(store: Pick<Store, "listMessageEvents" | "lastTurnCutOff">, threadId: string): LatestReply | null {
  // Newest first after sorting. Notices can follow the reply.
  const events = store.listMessageEvents(threadId, 20).sort((a, b) => b.seq - a.seq);
  const last = events[0];
  if (last?.event.kind === "error" && store.lastTurnCutOff(threadId)) return { at: last.at, text: last.event.text, error: true };
  const said = events.find((e) => e.event.kind !== "error");
  return said?.event.kind === "reply" ? { at: said.at, text: replyText(said.event, "\n\n") } : null;
}
