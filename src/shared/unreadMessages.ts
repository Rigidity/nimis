// Messages the agent never read because a Stop, a crash or a usage stop ended the turn (see the "turn-end" and "error" events).

import { isUndone, undoneIn } from "./rollback";
import type { QueuedMessage, StoredEvent, ThreadEvent } from "./types";
import { isChosenStep } from "./watchNote";

type UserEvent = Extract<ThreadEvent, { kind: "user" }>;
/** `live`: it was sent by then and not rolled back. */
export type UnreadMessage = { event: UserEvent; seq: number; at: number; live: boolean; resent: boolean };

/**
 * Those messages by uuid, and whether each has been sent again since. Going back in the queue isn't
 * being sent, and rolling back takes a message out of the conversation. One that itself went back in
 * the queue is left out: it's sent from there. Nor is one sent whose session couldn't start. `until`: whether they had been by that event.
 */
export function unreadMessages(events: readonly StoredEvent[], until = Infinity): Map<string, UnreadMessage> {
  const unread = new Set(events.flatMap(({ event }) => ((event.kind === "turn-end" || event.kind === "error") && event.unread) || []));
  if (!unread.size) return new Map();
  // An open chat can still have a message as it was before it went back.
  const restored = new Set(events.flatMap(({ event }) => (event.kind === "error" && event.restoredSeqs) || []));
  const messages = events.flatMap(({ seq, at, event }) => (event.kind === "user" && !event.requeued && !restored.has(seq) ? [{ seq, at, event }] : []));
  const undone = undoneIn(events.filter(({ seq }) => seq <= until));
  const unstarted = new Set(events.flatMap(({ event: e }) => (e.kind === "turn-end" && e.unstarted && e.answers?.filter((id) => !e.unread?.includes(id))) || []));
  const isLive = (seq: number) => seq <= until && !isUndone(undone, seq);
  const sent = messages.filter(({ seq, event }) => isLive(seq) && !(event.uuid && unstarted.has(event.uuid)));
  const resends = new Set(sent.map(({ event }) => event.resends));
  // The dashboard sends its answers again itself, as they were or changed. One message can have several.
  const answeredAt = new Map(sent.flatMap(({ seq, event }) => (event.dashboardAnswers ?? []).map(({ itemId }) => [itemId, seq] as const)));
  return new Map(messages.flatMap((m) => {
    const { uuid } = m.event;
    if (!uuid || !unread.has(uuid)) return [];
    const answers = savedAnswers(m.event);
    const resent = resends.has(uuid) || (!!answers?.length && answers.every(({ itemId }) => (answeredAt.get(itemId) ?? m.seq) > m.seq));
    return [[uuid, { ...m, live: isLive(m.seq), resent }] as const];
  }));
}

/** The dashboard's answers that are all a message says. One edited in the queue says more, which the dashboard doesn't have to send again. */
const savedAnswers = (m: Pick<UserEvent, "dashboardAnswers" | "directEdit">) => (m.directEdit ? undefined : m.dashboardAnswers);

/** What a queue sends again: unread messages by uuid, and what the dashboard's answers are to. */
export const resendsIn = (items: readonly Pick<QueuedMessage, "origin">[]): string[] =>
  items.flatMap(({ origin }) => [...(origin?.resends ? [origin.resends] : []), ...(origin?.dashboard ?? []).map((a) => a.itemId)]);

/** Whether all of an unread message waits in the queue again, given its resendsIn. */
export const isQueuedAgain = (uuid: string, message: Pick<UserEvent, "dashboardAnswers" | "directEdit">, resends: readonly string[]) => {
  const answers = savedAnswers(message);
  return (answers?.length ? answers.map((a) => a.itemId) : [uuid]).every((id) => resends.includes(id));
};

/** Whether the user can send one again from the chat: it's theirs, a next step they chose or another thread's. The dashboard sends its answers again, and Nimis's own notes, watch news and scheduled messages have had their time. */
export const canResend = (m: Pick<UserEvent, "text" | "dashboardAnswers" | "fromNimis" | "watchUpdates" | "scheduled">) => !(m.dashboardAnswers || (m.fromNimis && !isChosenStep(m.text)) || m.watchUpdates || m.scheduled);
