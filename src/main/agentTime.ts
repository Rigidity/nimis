/**
 * A moment as an agent reads it, in the Mac's time zone: "Fri, Dec 18, 3:42 PM PST". Agents get
 * the date and time a message was sent with it (see sentNote), and in handoff seeds and briefings.
 */
export function agentTime(ms: number): string {
  return new Date(ms).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** How long a message can wait (queued, or across a restart) before its delivery time is worth saying too. */
export const DELIVERY_DELAY_NOTED_MS = 60_000;

/**
 * When a message was sent: when it was queued, for one that waited in the queue, or else when it was
 * recorded. Used for the note sent with it, handoff history and get_thread alike.
 */
export function messageSentAt({ at, queuedAt }: { at: number; queuedAt?: number }): number {
  return queuedAt ?? at;
}

/**
 * `{ queuedAt }` for a user event delivered from the queue, when it waited long enough to matter;
 * nothing otherwise, so a message delivered at once reads as sent when it was recorded.
 */
export function queuedSince(sentAt: number, now = Date.now()): { queuedAt?: number } {
  return now - sentAt >= DELIVERY_DELAY_NOTED_MS ? { queuedAt: sentAt } : {};
}

/**
 * When a message was sent, for the note dispatched with it: "Sent Fri, Dec 18, 3:42 PM PST." When it
 * waited (in the queue, or for a restart), when it was delivered too, as the agent has no clock.
 */
// @prompt Sent time
export function sentNote(sentAt: number, deliveredAt: number): string {
  if (deliveredAt - sentAt < DELIVERY_DELAY_NOTED_MS) return `Sent ${agentTime(sentAt)}.`;
  return `Sent ${agentTime(sentAt)}, delivered ${agentTime(deliveredAt)}.`;
}
// @endprompt
