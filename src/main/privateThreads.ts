import { randomUUID } from "node:crypto";
import { replyText } from "@shared/types";
import type { PrivateMessage, PrivateRequest, PrivateView } from "@shared/privateThreads";
import type { Store } from "./db";
import type { Titler } from "./titler";

export const PRIVATE_ASSISTANT_PROMPT = "Answer the last user message. The JSON includes this private assistant’s manual memory as background and its messages in order. You have no tools.";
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
    const list = (): PrivateView => ({
      lastSendFailed: this.lastSendFailed, model, current: null,
      threads: this.store.privateChats().map(({ id, title }) => ({ id, title })),
      assistants: this.store.privateTextAssistants().map(({ id, title, assistantId }) => ({ id, title, assistantId })),
    });
    const open = (id: string, assistantId?: string): PrivateView => {
      const home = assistantId !== undefined && this.store.privateTextAssistants(id)
        .find(a => a.id === id && a.assistantId === assistantId);
      const existing = assistantId === undefined ? this.store.privateChats(id)[0] : home;
      if (!existing || existing.id !== id) throw new Error("Private thread not found.");
      const assistant = home ? { title: home.title, ...this.store.privateAssistantMemory(home.assistantId, id) } : undefined;
      return {
        threads: [], assistants: [], lastSendFailed: false, model: existing.model === model ? model : null,
        current: { id, originalModel: existing.model, messages: this.history(id), assistant },
      };
    };
    if (input.action === "list") return list();
    if (input.action === "open") return open(input.id, input.assistantId);
    if (this.pending) throw new Error("Wait for the current private reply.");
    const modelError = new Error("Model unavailable. Reload and check your Claude settings. No request was sent.");
    if (input.action === "createAssistant") {
      if (!model || input.model !== model) throw modelError;
      const created = this.store.createPrivateAssistant(input.name, "claude", model);
      return open(created.id, created.projectId);
    }
    const { id, assistantId } = input;
    if (id === null && (assistantId !== undefined || input.version !== undefined)) throw unavailable;
    const existing = id === null ? null : open(id, assistantId).current;
    const assistant = existing?.assistant;
    if (input.version !== assistant?.version) throw new Error("Private memory changed. Reload before continuing.");
    if (input.action === "saveMemory" && assistant) {
      this.store.savePrivateAssistantMemory(assistant.assistantId, input.id, input.version, input.text);
      return open(input.id, assistant.assistantId);
    }
    const messages = existing?.messages ?? [];
    if (input.action === "saveMemory" || input.messageCount !== messages.length)
      throw new Error("Private history changed. Reopen the thread before trying again.");
    if (input.action === "reset" && assistant) {
      const thread = this.store.getLocalThread(input.id)!;
      const next = this.store.replaceAssistant(thread, thread.cwd, true, () => {})!;
      return open(next.id, assistant.assistantId);
    }
    if (input.action === "delete" && existing) {
      if (assistant) this.store.deletePrivateAssistant(assistant.assistantId, existing.id);
      else this.store.deleteThread(existing.id);
      return list();
    }
    if (input.action !== "send" || typeof input.text !== "string" || !input.text.trim() || !this.titler.complete) throw unavailable;
    if (!model || input.model !== model || (existing && existing.originalModel !== model)) throw modelError;
    const guard = assistant && { assistantId: assistant.assistantId, version: assistant.version, messageCount: messages.length };
    const text = input.text.trim();
    messages.push({ role: "user", text });
    const prompt = JSON.stringify(assistant ? { memory: assistant.text, messages } : messages);
    if (prompt.length > 60000) throw new Error("Conversation too long. Shorten your message or start a new private thread.");
    this.checkUsage();
    const abort = new AbortController();
    let finish!: () => void;
    this.pending = { abort, done: new Promise<void>(resolve => { finish = resolve; }) };
    try {
      const answer = await this.titler.complete(assistant
        ? PRIVATE_ASSISTANT_PROMPT
        : PRIVATE_PROMPT, prompt, abort.signal, { provider: "claude", model, privateConversation: true, onUsage: this.onUsage });
      if (abort.signal.aborted || !answer.text.trim()) throw unavailable;
      const threadId = existing?.id ?? randomUUID();
      this.store.savePrivateExchange(threadId, !existing, model, text, answer.text, guard);
      this.lastSendFailed = false;
      return open(threadId, assistantId);
    } catch {
      this.lastSendFailed = true;
      try { this.checkUsage(); } catch (error) {
        if (error instanceof Error && error.message.startsWith("Nimis stopped Claude Code")) {
          throw new Error(error.message + " The reply was not confirmed. Provider charges may apply.");
        }
      }
      throw new Error("Private reply unavailable. Check the thread before trying again.");
    } finally {
      this.pending = undefined;
      finish();
    }
  }
}
