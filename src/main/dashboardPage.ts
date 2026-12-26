import type { LatestReply } from "@shared/dashboardPage";
import { questionList } from "@shared/questions";
import { replyText } from "@shared/types";
import { splitReply } from "@shared/messageRefs";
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
  const events = store.listMessageEvents(threadId, 20);
  const last = events.at(-1);
  const error = last?.event.kind === "error" && store.lastTurnCutOff(threadId) ? { error: last.event.text } : null;
  // Notices can follow the reply.
  const said = events.findLast((e) => e.event.kind !== "error");
  if (said?.event.kind !== "reply") return error && { at: last!.at, text: "", ...error };
  const optional = said.event.blocks.flatMap(b => b.type === "text" && b.optionalQuestions && b.dashboardQuestionId === undefined
    && b.text.trim() !== questionList(b.optionalQuestions) ? b.optionalQuestions : []);
  const asked = events.findLast((e) => e.event.kind === "user" && e.seq < said.seq)?.event;
  const about = asked?.kind === "user" && asked.fromUser ? splitReply(asked.text).reply : null;
  return { at: said.at, text: replyText(said.event, "\n\n"), ...error, ...(about?.seq === null && { about: about.text }), ...(optional.length && { optional }) };
}
