import { randomUUID } from "node:crypto";
import type { Prompt, Reply } from "@shared/elicitation";

export type Elicit = (request: Omit<Prompt, "id">, signal: AbortSignal) => Promise<Reply>;

// Only the current desktop port can answer. Nothing travels through the
// backend event stream, notification handlers or the shared remote API.
export class DesktopForms {
  private send?: (id: string, prompt?: Prompt) => void;
  private pending = new Map<string, (reply: Reply) => void>();

  attach(send: (id: string, prompt?: Prompt) => void) {
    this.clear();
    const active = this.send = (id: string, prompt?: Prompt) => send(id, prompt);
    return {
      answer: (id: string, reply: Reply) => {
        if (this.send === active) this.pending.get(id)?.(reply);
      },
      close: () => { if (this.send === active) this.clear(); },
    };
  }

  private clear() {
    this.send = undefined;
    for (const finish of this.pending.values()) finish({ action: "cancel" });
  }

  ask: Elicit = (request, signal) => new Promise(resolve => {
    const send = this.send;
    if (signal.aborted || !send) return resolve({ action: "cancel" });
    const id = randomUUID();
    const abort = () => finish({ action: "cancel" });
    const finish = (reply: Reply) => {
      if (!this.pending.delete(id)) return;
      signal.removeEventListener("abort", abort);
      resolve(reply);
      try { this.send?.(id, undefined); } catch { /* The window closed. */ }
    };
    this.pending.set(id, finish);
    signal.addEventListener("abort", abort, { once: true });
    try { send(id, { ...request, id }); } catch { abort(); }
  });
}
