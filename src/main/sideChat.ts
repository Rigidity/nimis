// Side chats: questions about a thread, answered beside it without its session knowing.
//
// Each question is asked of a new copy of the thread's session as it is then, even mid-turn, which
// only exists in memory and ends with the answer (see claude/side.ts and codex/side.ts). So the next
// question sees what the thread has done since, nothing is left on disk, and no process waits between
// questions. What was already said in the side chat goes along as text. The copy can only read, in the
// thread's folder (and, for Codex, what its commands and Git need): each provider's asker enforces
// that, not the instructions here.

import { basename } from "node:path";
import { type SideExchange, SIDE_QUESTION_MAX } from "@shared/sideChat";
import { NIMIS_NOTE } from "@shared/watchNote";
import { agentName, type ProviderId } from "@shared/providers";
import { type BackendEvent, type EffortLevel, isBusy, type Thread } from "@shared/types";
import { type AccountKey, isExisting, threadAccount } from "@shared/accounts";
import type { AccountLogin } from "./accounts";
import type { AgentEvent, RunnerHooks } from "./runner";

export interface SideRequest {
  provider: ProviderId;
  cwd: string;
  /** The session to copy, which stays as it is. */
  sessionId: string;
  model: string | null;
  effort: EffortLevel;
  prompt: string;
  /** Length of the current question at the end of the prompt. */
  questionLength?: number;
  /** The added account the session is on (see RunnerHooks.account), and where those are. */
  account?: AccountLogin;
  accountsRoot?: string;
}

export interface SideHooks {
  /** Ends the copy, and the asking, as soon as it can. */
  signal: AbortSignal;
  onEvent(event: AgentEvent): void;
  track: RunnerHooks["track"];
}

/** Asks a read-only copy of a session one question. Settles once its process has exited, and throws if it couldn't answer. */
export type SideAsker = (request: SideRequest, hooks: SideHooks) => Promise<void>;

/** What side chats need of the backend. */
export interface SideChatHost {
  /** The thread, or throws saying why it can't be asked about now. */
  thread(id: string): Thread & { sessionId: string };
  /** What the copy needs to run on the thread's account. Throws if that can't be used. */
  account(thread: Thread): Pick<SideRequest, "account" | "accountsRoot">;
  ask: SideAsker;
  track(threadId: string, provider: ProviderId): RunnerHooks["track"];
  emit(event: BackendEvent): void;
  /** Usage a copy reported while it ran. `thread` here and in spent is as it was when asked. */
  usage(thread: Thread, event: Extract<AgentEvent, { type: "plan-usage" | "codex-tokens" }>): void;
  /** An answer ended, having cost `cost`: not called when that isn't known. `onPlan` is whether it reported plan usage. */
  spent(thread: Thread, cost: number, onPlan: boolean, startedAt: number): void;
}

interface Running {
  threadId: string;
  exchange: SideExchange;
  account: AccountKey;
  abort: AbortController;
  /** Settles once its process has exited. */
  ended: Promise<void>;
}

/** Streamed text goes out at most this often. */
const PARTIAL_MS = 100;
/** How much of the earlier side chat a question carries, in characters. */
const EARLIER_MAX = 24_000;

/**
 * A question as the copy gets it, after what was already said in the side chat. What it is goes here
 * rather than in the instructions, which a copied session can overlook while it's busy with the
 * thread's own work. Never starts as a command would.
 */
export function sidePrompt({ cwd, status }: Pick<Thread, "cwd" | "status">, earlier: readonly Pick<SideExchange, "question" | "answer">[], question: string): string {
  const all = earlier.map((e) => `User: ${e.question}\nYou: ${e.answer || "(no answer)"}`).join("\n\n");
  const said = all.length > EARLIER_MAX ? `…${all.slice(-EARLIER_MAX)}` : all;
  // @prompt Side chat question
  const note = `${NIMIS_NOTE} this is a side chat beside the user's thread, and you are a read-only copy of its session so far. ` +
    "The thread itself never sees this. Don't continue or repeat its work here. " +
    (status === "awaiting-approval" ? "It's waiting for the user right now, to approve something or answer a question in the thread. The messages just above may say that step was interrupted. That's wrong, an effect of making this copy mid-step: it's still waiting there, and that's what to tell the user. "
      : isBusy(status) ? "It's working right now. The messages just above may say its last step was interrupted. That's wrong, an effect of making this copy mid-step: the step is still running in the thread, and that's what to tell the user. "
        : "It isn't working right now. ") +
    `You can look through ${cwd}, with commands that only read if you have a shell, but can't change anything, use the network or act in any other way. ` +
    "If something should be done, say what the user could send to the thread. Answer only the side question below, directly, without bringing up this note.";
  const before = said ? `Earlier in this side chat:\n\n${said}\n\n` : "";
  return `${note}\n\n${before}Side question: ${question}`;
  // @endprompt
}

/** What a tool call is doing, in a few words. */
function activityOf(name: string, input: unknown): string {
  const args = (input ?? {}) as Record<string, unknown>;
  if (name === "Read" && typeof args.file_path === "string") return `Reading ${basename(args.file_path)}`;
  if (name === "Grep" || name === "Glob") return "Searching files";
  return "Looking through the folder";
}

export class SideChats {
  private chats = new Map<string, SideExchange[]>();
  private running = new Set<Running>();

  constructor(private host: SideChatHost) {}

  get(threadId: string): SideExchange[] {
    return this.chats.get(threadId) ?? [];
  }

  /** Asks a question. Throws if it can't be, and otherwise resolves once it's on its way. */
  async ask(threadId: string, text: string): Promise<void> {
    const question = text.trim();
    if (!question) throw new Error("Type a question first.");
    if (question.length > SIDE_QUESTION_MAX) throw new Error("That question is too long.");
    const thread = this.host.thread(threadId);
    // One that was stopped may still be exiting. It's a copy of its own, so there's no need to wait.
    if (this.of(threadId).some((r) => !r.abort.signal.aborted)) throw new Error("Wait for the answer, or stop it first.");
    const earlier = this.get(threadId);
    const exchange: SideExchange = { question, answer: "", status: "running" };
    this.chats.set(threadId, [...earlier, exchange]);
    const abort = new AbortController();
    const running: Running = { threadId, exchange, account: threadAccount(thread), abort, ended: Promise.resolve() };
    this.running.add(running);
    running.ended = this.answer(thread, running, sidePrompt(thread, earlier, question));
    this.changed(threadId);
  }

  /** The thread's answers whose process hasn't exited yet: the one being written, and any just stopped. */
  private of(threadId: string): Running[] {
    return [...this.running].filter((r) => r.threadId === threadId);
  }

  /** Stops the answer being written, keeping what's there. `why` says so when it wasn't the user. Resolves once its process has exited. */
  async stop(threadId: string, why?: string): Promise<void> {
    const all = this.of(threadId);
    for (const { exchange, abort } of all) {
      if (abort.signal.aborted) continue;
      Object.assign(exchange, { status: "stopped", activity: undefined, error: why });
      abort.abort();
      this.changed(threadId);
    }
    await Promise.all(all.map((r) => r.ended));
  }

  /** Forgets the thread's side chat. `why` says so when it wasn't the user. Resolves once its processes have exited. */
  async close(threadId: string, why?: string): Promise<void> {
    const all = this.of(threadId);
    for (const { abort } of all) abort.abort();
    if (this.chats.delete(threadId)) this.host.emit({ type: "side-chat-updated", threadId, exchanges: [], ...(why && { ended: why }) });
    await Promise.all(all.map((r) => r.ended));
  }

  stopAccount(account: AccountKey, why: string): void {
    for (const r of this.running) if (r.account === account && !r.abort.signal.aborted) void this.stop(r.threadId, why);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.running].map((r) => this.close(r.threadId)));
  }

  private async answer(thread: Thread & { sessionId: string }, running: Running, prompt: string): Promise<void> {
    const { exchange, abort } = running;
    const { id, provider } = thread;
    const startedAt = Date.now();
    const written: string[] = [];
    let partial = "";
    let cost: number | null = null;
    let onPlan = false;
    let finished = false;
    let failure: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      if (abort.signal.aborted) return;
      exchange.answer = [...written, partial.trim()].filter(Boolean).join("\n\n");
    };
    const onEvent = (event: AgentEvent) => {
      switch (event.type) {
        case "plan-usage":
          onPlan = true;
          // A stopped answer's account may be signed in as someone else by now.
          if (abort.signal.aborted && !isExisting(threadAccount(thread))) return;
        // falls through
        case "codex-tokens":
          this.host.usage(thread, event);
          return;
        case "stream-start":
          partial = "";
          return;
        case "stream-text":
          partial += event.text;
          exchange.activity = undefined;
          show();
          timer ??= setTimeout(() => {
            timer = undefined;
            this.changed(id, true);
          }, PARTIAL_MS);
          return;
        case "record": {
          const record = event.event;
          if ("agent" in record && record.agent) return;
          if (record.kind === "turn-end") {
            finished = true;
            // Not the session's total, which in a copy starts with what the thread itself has cost.
            cost = record.turnCostUsd ?? null;
            if (!record.ok) failure = record.failure ?? "The turn failed.";
          }
          if (record.kind !== "reply") return;
          partial = "";
          for (const block of record.blocks) {
            if (block.type === "text" && block.text.trim()) written.push(block.text.trim());
            if (block.type === "tool" && !abort.signal.aborted) exchange.activity = activityOf(block.name, block.input);
          }
          show();
          this.changed(id);
        }
      }
    };
    try {
      await this.host.ask({ provider, cwd: thread.cwd, sessionId: thread.sessionId, model: thread.model, effort: thread.effort, prompt, questionLength: exchange.question.length, ...this.host.account(thread) },
        { signal: abort.signal, onEvent, track: this.host.track(id, provider) });
      if (!finished) failure ??= `${agentName(provider)} stopped before answering.`;
    } catch (err) {
      failure ??= err instanceof Error ? err.message : String(err);
    }
    clearTimeout(timer);
    this.running.delete(running);
    if (cost !== null) this.host.spent(thread, cost, onPlan, startedAt);
    // Stopping it has already said how it ended.
    if (abort.signal.aborted) return;
    Object.assign(exchange, { status: failure ? "failed" : "done", activity: undefined, error: failure });
    this.changed(id);
  }

  /** `latest` sends only the last exchange, for the many updates while its answer is written. */
  private changed(threadId: string, latest = false): void {
    const exchanges = this.chats.get(threadId);
    if (!exchanges) return;
    const from = latest ? exchanges.length - 1 : 0;
    this.host.emit({ type: "side-chat-updated", threadId, exchanges: structuredClone(exchanges.slice(from)), ...(from && { from }) });
  }
}
