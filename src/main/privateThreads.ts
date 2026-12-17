import { randomUUID } from "node:crypto";
import { replyText } from "@shared/types";
import type { PrivateMessage, PrivateRequest, PrivateView } from "@shared/privateThreads";
import type { Store } from "./db";
import type { Titler } from "./titler";

export const PRIVATE_PROMPT = "Answer the last user message in this private conversation. The JSON array contains the conversation in order. You have no tools.";

// No ordinary runner, event emitter, title generation, memory or tool registry.
// Each turn gets only this conversation. Publish a pair of messages only on success.
export class PrivateThreads {
  private pending?: AbortController;

  constructor(private store: Store, private titler: Titler, private model: () => string | null, private checkUsage: () => void,
    private onUsage: import("./titler").CompletionModel["onUsage"]) {}

  stop() {
    this.pending?.abort();
  }

  private history(id: string): PrivateMessage[] {
    return this.store.listEvents(id).map(({ event }) => {
      if (event.kind === "user") return { role: "user", text: event.text };
      if (event.kind === "reply") return { role: "assistant", text: replyText(event) };
      throw new Error("Unsupported private history.");
    });
  }

  async request(input: PrivateRequest): Promise<PrivateView> {
    const unavailable = new Error("Private thread unavailable.");
    const model = this.model();
    const id = input.action === "list" ? null : input.id;
    const existing = id && typeof id === "string" ? this.store.privateChats(id)[0] : undefined;
    if (id !== null && !existing) throw unavailable;
    const view = (current: string | null): PrivateView => ({
      threads: current ? [] : this.store.privateChats().map(({ id, title }) => ({ id, title })),
      current: current ? { id: current, originalModel: existing?.model ?? model, messages: this.history(current) } : null,
      model: current && existing && existing.model !== model ? null : model,
    });
    if (input.action === "list") return view(null);
    if (input.action === "open" && existing) return view(existing.id);
    if (this.pending) throw new Error("Wait for the current private reply.");
    if (input.action === "delete" && existing) {
      this.store.deleteThread(existing.id);
      return view(null);
    }
    if (input.action !== "send" || !model || input.model !== model || (existing && existing.model !== model) ||
        typeof input.text !== "string" || !input.text.trim() || !this.titler.complete) throw unavailable;
    const messages = existing ? this.history(existing.id) : [];
    const text = input.text.trim();
    messages.push({ role: "user", text });
    const prompt = JSON.stringify(messages);
    if (prompt.length > 60000) throw new Error("Conversation too long. Shorten your message or start a new private thread.");
    this.checkUsage();
    const abort = this.pending = new AbortController();
    try {
      const answer = await this.titler.complete(PRIVATE_PROMPT, prompt, abort.signal, { provider: "claude", model, onUsage: this.onUsage });
      if (abort.signal.aborted || !answer.text.trim()) throw unavailable;
      const threadId = existing?.id ?? randomUUID();
      this.store.savePrivateExchange(threadId, !existing, model, text, answer.text);
      return view(threadId);
    } catch {
      this.checkUsage();
      throw new Error("Private reply unavailable. Check the thread before trying again.");
    } finally {
      this.pending = undefined;
    }
  }
}
