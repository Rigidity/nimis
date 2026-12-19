import { DELIVERY_DELAY_NOTED_MS, type StoredEvent } from "@shared/types";

/**
 * A moment as an agent reads it, in the Mac's time zone: "Fri, Dec 18, 3:42 PM PST", with the year when it isn't this one. Agents get
 * the date and time a message was sent with it (see sentNote), and in handoff seeds and briefings.
 */
export function agentTime(ms: number): string {
  const date = new Date(ms);
  const year = date.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined;
  return date.toLocaleString("en-US", { weekday: "short", year, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/**
 * When a stored message was sent: when it was queued, for one delivered from the queue, or else when
 * it was recorded. Used for the note sent with it, handoff history and the MCP reads alike.
 */
export function eventSentAt({ at, event }: Pick<StoredEvent, "at" | "event">): number {
  return event.kind === "user" ? event.sentAt ?? at : at;
}

/**
 * When a message was sent, for the note dispatched with it: "Sent Fri, Dec 18, 3:42 PM PST." When it
 * waited (in the queue, or for a restart) a minute or more, when it was delivered too, as the agent
 * has no clock of its own.
 */
// @prompt Sent time
export function sentNote(sentAt: number, deliveredAt: number): string {
  if (deliveredAt - sentAt < DELIVERY_DELAY_NOTED_MS) return `Sent ${agentTime(sentAt)}.`;
  return `Sent ${agentTime(sentAt)}, delivered ${agentTime(deliveredAt)}.`;
}
// @endprompt

/** A snooze's wake time as snooze_thread reports it, in this Mac's time zone. */
export function wakeTimes(until: number) {
  return { snoozedUntil: new Date(until).toISOString(), local: new Date(until).toString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}
