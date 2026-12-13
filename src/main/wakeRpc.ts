import type { Rpc } from "@shared/rpc";
import type { WakeAlarm, WakeRequest, WakeResult } from "./wake";

/** Main deduplicates across backend restarts. Signal acceptance separately so ntfy can start
 * immediately, while the final reply still reports how local playback went. */
export function ringOnMac(rpc: Rpc, alarm: WakeAlarm, request: WakeRequest, attempt: number) {
  return alarm.ring(request, () => rpc.emit("wakeAccepted", attempt));
}

export class WakeClient {
  private next = 0;
  private callbacks = new Map<number, () => void>();

  event = (name: string, args: unknown[]) => {
    if (name === "wakeAccepted") this.callbacks.get(args[0] as number)?.();
  };

  async ring(rpc: Rpc, request: WakeRequest, accepted: () => void) {
    // Concurrent retries of one request ID must not replace each other's callbacks.
    const attempt = ++this.next;
    this.callbacks.set(attempt, accepted);
    try {
      return await rpc.call<WakeResult>("wake", request, attempt);
    } finally {
      this.callbacks.delete(attempt);
    }
  }
}
