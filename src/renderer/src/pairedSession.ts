// The conversation of a thread on a linked computer, kept current while its page is open. It's read every
// moment rather than pushed, and what changed goes out as the same events this computer's own threads give,
// so the page's components follow it as they do any other thread.

import type { DesktopConversation, DesktopRequest, DesktopResponse } from "@shared/desktop";
import { type BackendEvent, isBusy, type NimisApi, type StoredEvent, type ThreadQueue } from "@shared/types";
import { errorText } from "./errors";
import { pairedId, pairedPart, pairedThread } from "./pairedId";

const BUSY_MS = 300;
const IDLE_MS = 1500;
const RETRY_MS = 2000;

export interface PairedSnapshot {
  /** Its thread and approvals carry the paired id. Null until it's first read. */
  conversation: DesktopConversation | null;
  /** All of its history has arrived. */
  loaded: boolean;
  /** Read twice since its page opened or contact came back: what came meanwhile is in the first, and has been shown by the second. */
  current: boolean;
  /** The thread was deleted, or isn't shared any more. */
  missing: boolean;
  /** Why the last read failed, until one works. */
  error: string | null;
}

const EMPTY: PairedSnapshot = { conversation: null, loaded: false, current: false, missing: false, error: null };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class PairedSession {
  readonly thread: string;
  events: StoredEvent[] = [];
  private snapshot = EMPTY;
  private listeners = new Set<() => void>();
  private users = 0;
  /** How often everything new was read since its page opened, or contact came back. */
  private reads = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading: Promise<void> | null = null;
  /** Asked for while a read was under way, which may have been from before. */
  private again = false;
  /** Which side chat was last passed on, by what its computer calls that state. Undefined until the page is first read. */
  private sideChat: string | null | undefined;
  private readingSideChat = false;

  constructor(
    private readonly trustId: string,
    private readonly id: string,
    private readonly request: (request: DesktopRequest) => Promise<DesktopResponse>,
    private readonly emit: (event: BackendEvent) => void,
  ) {
    this.thread = pairedId(trustId, id);
  }

  get = (): PairedSnapshot => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  private set(patch: Partial<PairedSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Keeps it current until the returned function is called. */
  open(): () => void {
    if (this.users++ === 0) {
      this.reads = 0;
      this.set({ current: false });
      this.poke();
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      if (--this.users === 0) clearTimeout(this.timer);
    };
  }

  get isOpen(): boolean {
    return this.users > 0;
  }

  /** Reads now rather than at the next turn, as after an action. */
  poke(): void {
    clearTimeout(this.timer);
    if (this.reading) this.again = true;
    else void this.read();
  }

  /** Resolves once all of its history is here, and rejects with why it can't be. */
  async load(): Promise<void> {
    while (!this.snapshot.loaded) {
      if (this.snapshot.missing) throw new Error("This thread is no longer available.");
      const failed = await (this.reading ?? this.read()).then(() => this.snapshot.error);
      if (failed) throw new Error(failed);
    }
  }

  private read(): Promise<void> {
    clearTimeout(this.timer);
    this.reading = this.readOnce().then((wait) => {
      this.reading = null;
      const soon = this.again;
      this.again = false;
      if (this.isOpen && !this.snapshot.missing) this.timer = setTimeout(() => void this.read(), soon ? 0 : wait);
    });
    return this.reading;
  }

  /** Reads what's new, and returns how long to wait before the next. */
  private async readOnce(): Promise<number> {
    try {
      const answer = await this.request({ kind: "read", id: this.id, after: this.events.at(-1)?.seq ?? 0 });
      if (answer.missingThread) {
        this.events = [];
        this.set({ missing: true, conversation: null, loaded: false });
        return RETRY_MS;
      }
      const { conversation: next } = answer;
      if (!next || next.thread.id !== this.id || !answer.events) throw new Error("Incompatible desktop response.");
      this.take(next, answer.events.map((e) => ({ ...e, threadId: this.thread })));
      return next.more ? 0 : isBusy(next.thread.status) ? BUSY_MS : IDLE_MS;
    } catch (error) {
      this.reads = 0;
      this.set({ error: errorText(error), current: false });
      return RETRY_MS;
    }
  }

  private take(read: DesktopConversation, events: StoredEvent[]): void {
    const { thread, trustId } = this;
    const before = this.snapshot.conversation;
    const next: DesktopConversation = {
      ...read,
      thread: pairedThread(trustId, read.thread),
      approvals: read.approvals.map((a) => ({ ...a, threadId: thread })),
      queue: this.queue(read.queue),
      ...(read.page && { page: { ...read.page, browser: read.page.browser && { ...read.page.browser, threadId: thread } } }),
    };
    // Unchanged parts stay the same objects, so the memoized page doesn't render for every read.
    if (before) {
      if (same(before.thread, next.thread)) next.thread = before.thread;
      if (same(before.approvals, next.approvals)) next.approvals = before.approvals;
      if (same(before.turns, next.turns)) next.turns = before.turns;
      if (before.page && same(before.page, next.page)) next.page = before.page;
    }
    this.events = this.events.concat(events);
    const { loaded } = this.snapshot;
    if (!read.more) this.reads++;
    const current = this.isOpen && this.reads > 1;
    if (events.length || !loaded || current !== this.snapshot.current || this.snapshot.error || !same({ ...before, revision: 0 }, { ...next, revision: 0 }))
      this.set({ conversation: next, loaded: loaded || !read.more, current, error: null, missing: false });
    // Before it has loaded, load's caller gets all of these together.
    if (loaded) for (const event of events) this.emit({ type: "thread-event", event });
    const page = next.page, had = before?.page;
    // The panel reads it as it opens. One read at a time, so an older answer never replaces a newer one, and
    // what changed meanwhile, or couldn't be read, is asked for at the next turn.
    if (page && this.sideChat === undefined) this.sideChat = page.sideChat;
    else if (page && page.sideChat !== this.sideChat && !this.readingSideChat) void this.readSideChat(page.sideChat);
    if (before?.partial !== next.partial) this.emit({ type: "thread-partial", threadId: thread, text: next.partial });
    if (!same(before?.queue, next.queue)) this.emit({ type: "queue-updated", queue: next.queue });
    if (!same(before?.turns, next.turns)) this.emit({ type: "turn-changes-updated", threadId: thread });
    if (!page || page === had) return;
    if (!same(had?.tasks, page.tasks)) this.emit({ type: "tasks-changed", threadId: thread, ...(page.tasks ?? { taskIds: [], subagents: 0, otherTasks: 0 }) });
    if (!same(had?.totals, page.totals)) this.emit({ type: "changes-updated", threadId: thread, totals: page.totals });
    if (!same(had?.browser, page.browser)) this.emit({ type: "browser-updated", threadId: thread, state: page.browser });
  }

  private async readSideChat(state: string | null): Promise<void> {
    this.readingSideChat = true;
    const answer = await this.request({ kind: "fetch", id: this.id, call: "sideChat", args: [] }).catch(() => null);
    this.readingSideChat = false;
    if (!answer) return;
    this.sideChat = state;
    this.emit({ type: "side-chat-updated", threadId: this.thread, exchanges: answer.value as Awaited<ReturnType<NimisApi["sideChat"]>> });
  }

  /** The queue with ids this computer's components can act on. */
  queue(queue: ThreadQueue): ThreadQueue {
    return { ...queue, threadId: this.thread, items: queue.items.map((m) => ({ ...m, id: pairedPart(this.thread, m.id), threadId: this.thread })) };
  }
}
