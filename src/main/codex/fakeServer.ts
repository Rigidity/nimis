// An in-memory stand-in for Codex's app server, for tests: it answers nimis's requests with
// handlers the test sets, and sends notifications and requests of its own when told to.

import type { CodexTransport } from "./rpc";

type Handler = (params: Record<string, unknown>) => unknown;

export class FakeCodexServer implements CodexTransport {
  /** Every request nimis sent, in order. */
  requests: { method: string; params: Record<string, unknown> }[] = [];
  notifications: string[] = [];
  closed = false;
  private handlers = new Map<string, Handler>();
  private listener: (line: string) => void = () => {};
  private closeListener: (error: Error | null) => void = () => {};
  private nextId = 1000;
  private answers = new Map<number, (message: { result?: unknown; error?: { message: string } }) => void>();

  constructor(handlers: Record<string, Handler> = {}) {
    this.handlers.set("initialize", () => ({ userAgent: "nimis/0.180.0 (fake)" }));
    const profile = (p: Record<string, unknown>) => p.permissions ? { activePermissionProfile: { id: p.permissions }, sandbox: { type: "readOnly", networkAccess: true } } : {};
    this.handlers.set("thread/start", (p) => ({ ...profile(p), thread: { id: "codex-thread" }, model: "gpt-6-luna" }));
    this.handlers.set("thread/resume", (p) => ({ ...profile(p), thread: { id: p.threadId }, model: "gpt-6-luna" }));
    this.handlers.set("account/rateLimits/read", () => ({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 100 } } }));
    this.handlers.set("thread/backgroundTerminals/list", () => ({ data: [], nextCursor: null }));
    this.handlers.set("turn/start", () => ({ turn: { id: `turn-${this.requests.length}`, status: "inProgress" } }));
    this.handlers.set("turn/settings/update", () => ({ status: "applied" }));
    this.handlers.set("turn/steer", () => ({}));
    this.handlers.set("turn/interrupt", () => ({}));
    this.handlers.set("thread/compact/start", () => ({}));
    for (const [method, handler] of Object.entries(handlers)) this.handlers.set(method, handler);
  }

  handle(method: string, handler: Handler): void {
    this.handlers.set(method, handler);
  }

  send(line: string): void {
    const message = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
    if (message.method === undefined) {
      this.answers.get(message.id!)?.(message);
      this.answers.delete(message.id!);
      return;
    }
    if (message.id === undefined) {
      this.notifications.push(message.method);
      return;
    }
    const params = message.params ?? {};
    this.requests.push({ method: message.method, params });
    const handler = this.handlers.get(message.method);
    // A handler can return a promise, to answer later (or never).
    Promise.resolve()
      .then(() => {
        if (!handler) throw new Error(`No handler for ${message.method}`);
        return handler(params);
      })
      .then(
        (result) => !this.closed && this.reply({ id: message.id, result: result ?? {} }),
        (err) => !this.closed && this.reply({ id: message.id, error: { code: (err as { code?: number }).code ?? (handler ? -32000 : -32601), message: (err as Error).message } }),
      );
  }

  onLine(listener: (line: string) => void): void {
    this.listener = listener;
  }

  onClose(listener: (error: Error | null) => void): void {
    this.closeListener = listener;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeListener(null);
  }

  /** The server going away by itself. */
  crash(error: Error): void {
    this.closed = true;
    this.closeListener(error);
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.reply({ method, params });
  }

  /** Sends nimis a request; resolves with its answer. */
  request(method: string, params: Record<string, unknown>): { id: number; answer: Promise<{ result?: unknown; error?: { message: string } }> } {
    const id = this.nextId++;
    const answer = new Promise<{ result?: unknown; error?: { message: string } }>((resolve) => this.answers.set(id, resolve));
    this.reply({ id, method, params });
    return { id, answer };
  }

  /** The params of the last request of this method. */
  last(method: string): Record<string, unknown> | undefined {
    return this.requests.findLast((r) => r.method === method)?.params;
  }

  count(method: string): number {
    return this.requests.filter((r) => r.method === method).length;
  }

  private reply(message: unknown): void {
    this.listener(JSON.stringify(message));
  }
}
