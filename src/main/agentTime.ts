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
 * When a message was sent, for the note dispatched with it: "Sent Fri, Dec 18, 3:42 PM PST." When it
 * waited (in the queue, or for a restart), when it was delivered too, as the agent has no clock.
 */
// @prompt Sent time
export function sentNote(sentAt: number, deliveredAt: number): string {
  if (deliveredAt - sentAt < DELIVERY_DELAY_NOTED_MS) return `Sent ${agentTime(sentAt)}.`;
  return `Sent ${agentTime(sentAt)}, delivered ${agentTime(deliveredAt)}.`;
}
// @endprompt
