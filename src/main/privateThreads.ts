import { randomUUID } from "node:crypto";
import { replyText } from "@shared/types";
import type { PrivateMessage, PrivateRequest, PrivateView } from "@shared/privateThreads";
import type { Store } from "./db";
import type { Titler } from "./titler";

export const PRIVATE_PROMPT = "Answer the last user message in this private conversation. The JSON array contains the conversation in order. You have no tools.";

// No ordinary runner, event emitter, title generation, memory or tool registry.
// Each turn gets only this conversation. Publish a pair of messages only on success.
export class PrivateThreads {
  private lastSendFailed = false;
  private pending?: { abort: AbortController; done: Promise<void> };

  constructor(private store: Store, private titler: Titler, private model: () => string | null, private checkUsage: () => void,
    private onUsage: import("./titler").CompletionModel["onUsage"]) {}

  get inFlight() { return !!this.pending; }

  stop() {
    this.pending?.abort.abort();
  }

  private history(id: string): PrivateMessage[] {
    return this.store.listEvents(id).map(({ event }) => {
      if (event.kind === "user") return { role: "user", text: event.text };
      if (event.kind === "reply") return { role: "assistant", text: replyText(event) };
      throw new Error("Unsupported private history.");
    });
  }

  async request(input: PrivateRequest): Promise<PrivateView> {
    // A dialog may be dismissed during a paid turn. Reopening must not offer
    // another send against stale history, even after a renderer reload.
    while (this.pending && (input.action === "list" || input.action === "open")) await this.pending.done;
    const unavailable = new Error("Private thread unavailable.");
    const model = this.model();
    const id = input.action === "list" ? null : input.id;
    const existing = id && typeof id === "string" ? this.store.privateChats(id)[0] : undefined;
    if (id !== null && !existing) throw new Error("Private thread not found.");
    const view = (current: string | null): PrivateView => ({
      lastSendFailed: !current && this.lastSendFailed,
      threads: current ? [] : this.store.privateChats().map(({ id, title }) => ({ id, title })),
      current: current ? { id: current, originalModel: existing?.model ?? model, messages: this.history(current) } : null,
      model: current && existing && existing.model !== model ? null : model,
    });
    if (input.action === "list") return view(null);
    if (input.action === "open" && existing) return view(existing.id);
    if (this.pending) throw new Error("Wait for the current private reply.");
    // Exchanges are append-only and IDs are never reused. A second tab may have advanced the thread.
    const messages = existing ? this.history(existing.id) : [];
    if ((input.action === "send" || input.action === "delete") && input.messageCount !== messages.length)
      throw new Error("Private history changed. Reopen the thread before trying again.");
    if (input.action === "delete" && existing) {
      this.store.deleteThread(existing.id);
      return view(null);
    }
    if (input.action !== "send" || !model || input.model !== model || (existing && existing.model !== model) ||
        typeof input.text !== "string" || !input.text.trim() || !this.titler.complete) throw unavailable;
    const text = input.text.trim();
    messages.push({ role: "user", text });
    const prompt = JSON.stringify(messages);
    if (prompt.length > 60000) throw new Error("Conversation too long. Shorten your message or start a new private thread.");
    this.checkUsage();
    const abort = new AbortController();
    let finish!: () => void;
    this.pending = { abort, done: new Promise<void>(resolve => { finish = resolve; }) };
    try {
      const answer = await this.titler.complete(PRIVATE_PROMPT, prompt, abort.signal, { provider: "claude", model, onUsage: this.onUsage });
      if (abort.signal.aborted || !answer.text.trim()) throw unavailable;
      const threadId = existing?.id ?? randomUUID();
      this.store.savePrivateExchange(threadId, !existing, model, text, answer.text);
      this.lastSendFailed = false;
      return view(threadId);
    } catch {
      this.lastSendFailed = true;
      this.checkUsage();
      throw new Error("Private reply unavailable. Check the thread before trying again.");
    } finally {
      this.pending = undefined;
      finish();
    }
  }
}
