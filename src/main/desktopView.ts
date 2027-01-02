// What a linked desktop may see of this one. A thread hidden from other computers (see
// hiddenFromComputers) isn't there for them: it's left out of every list, refused by id, and taken out
// of what Nimis itself writes about it in threads that are visible. Whatever answers a linked desktop goes
// through here. Phones connected to this computer come in through remote.ts, with
// credentials of their own, and see hidden threads as usual.
//
// Text an agent or the user wrote is left alone, except as the input of a call to one of Nimis's own tools,
// and the references to messages in it, which Nimis wrote (see messageRefs.ts).

import type { ApprovalRequest, ImportedMessage, QueuedMessage, Schedule, ScheduledInput, StoredEvent, Thread, ThreadEvent, ThreadQueue, ToolResult, TurnChanges } from "@shared/types";
import type { PrAssignment } from "@shared/workDecision";
import type { WatchDisplay } from "@shared/watchUpdate";
import { withoutHiddenRefs } from "@shared/messageRefs";
import { FOLLOW_UP_FOR, FORKED_FROM, parseSenderNote, WATCHER_ANSWER, WATCHER_DENIAL } from "@shared/threadRefs";
import { PRIVATE_OWNER, UNKNOWN_OWNER } from "./fileOwners";
import { promptStart, type Store } from "./db";
import { BRIEFING_CONTEXT_START } from "./resume";
import { frameWatchNote, isNimisNote, watchNoteLines } from "@shared/watchNote";
import { DASHBOARD_TOOL_NAMES, isDashboardNote, quotesDashboard, WAITS_ON_DASHBOARD } from "./dashboardText";

type DesktopStore = Pick<Store, "isHiddenFromComputers" | "isPrivateHome" | "hasHiddenThreads" | "getThread" | "getSchedule" | "getValue" | "toolCallInput" | "toolCallResult" | "turnMessage" | "getEvent">;
type EventContent = Pick<StoredEvent, "threadId" | "seq" | "event">;

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Stands for a hidden thread wherever something must be said. */
export const HIDDEN_NOTE = "About a thread hidden from this computer.";
const HIDDEN_QUOTE = "[Quoted a message from a thread hidden from this computer]";
/** What agents put on the dashboard, and a reply there quotes, can be about a hidden thread without naming it. */
const HIDDEN_ITEM = "[Quoted something on the user's dashboard, which isn't shown on linked computers while a thread is hidden]";
const HIDDEN_UPDATE = `From Nimis: ${HIDDEN_NOTE}`;
const HIDDEN_BRIEFING = "From Nimis: its record of this project for the briefing includes a thread hidden from this computer, so it isn't shown here.";
const NIMIS_TOOL = "mcp__nimis__";
/** Their input and answers can be about a hidden thread without naming it: a PR, result or suggestion can come from its work, and the dashboard's calls name items by id. */
const ABOUT_THREADS = ["record_pr_outcome", "mark_ready", "share_outcome", "suggest_work", ...DASHBOARD_TOOL_NAMES];
const HIDDEN_ANSWERS = "From Nimis: this is about the user's dashboard. The text isn't shown on linked computers while a thread is hidden.";
/** What a watch update says a thread asks there (see watchReport). */
const ASKS = new RegExp(String.raw`( ${WAITS_ON_DASHBOARD}): "(?:[^"\\]|\\.)*" \(item [\w-]+\)(?:; "(?:[^"\\]|\\.)*" \(item [\w-]+\))*`, "g");
const literal = (s: string) => s.replace(/[(]/g, "\\$&");
const FOLLOW_UP = new RegExp(`(\\n\\n${FOLLOW_UP_FOR})thread ([0-9a-f-]{36})(?=\\.)`, "g");
const WATCHER = new RegExp(`(${literal(WATCHER_ANSWER)}|${literal(WATCHER_DENIAL)})([0-9a-f-]{36})`, "g");
// A watch update quotes the call that waits for approval, which can be one that starts a hidden thread (see watchLine).
const WAITING_CALL = /( is waiting for approval \S+ to use Nimis · [\w ]+): "(?:[^"\\]|\\.)*"/g;
/** What a relaunch's approval says of the other threads. */
export const othersWorking = (n: number): string => (n === 0 ? "No other thread is working" : `${n} other ${n === 1 ? "thread is" : "threads are"} working`);
/** How many threads there are, as a relaunch's approval and list_projects give it, which tells of hidden ones. */
const WORKING = / (?:No other thread is|\d+ other threads? (?:is|are)) working(?=[;.])/;
const ACTIVE = /("activeThreads":\s*)\d+/g;
/** What a briefing, from when Nimis made them, says of the threads past the ones it lists. */
const UNLISTED = /^- … and \d+ more\.$/gm;
const REQUEST = /^(Nimis · [\w ]+): "[\s\S]*"$/;
/** How a rollback says which thread is in its way. Whether that one is hidden can't be told from its title. */
const OTHER_THREAD = /The thread “[\s\S]*” (?=(?:is working|has worked) in this folder)/;
const FORK = new RegExp(`^${FORKED_FROM}[\\s\\S]*”\\.`);

/** get_usage's answer without what merged PRs took, which adds up hidden threads' work too. */
function withoutOutcomes(text: string): string {
  if (!text.includes('"mergedPrs"')) return text;
  try {
    const { mergedPrs: _, ...rest } = JSON.parse(text) as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return HIDDEN_NOTE;
  }
}

/** What Nimis calls an account (see labelledAccount), whose provider's name is all another computer is told. */
const ACCOUNT = String.raw`\b(Claude Code|Codex) \((?:[^()]|\([^()]*\)){0,60}\)`;
/**
 * What says something else without the name, or of how many accounts there are and how each is doing: the texts of
 * automaticBlocked, accountBlocked and describeUsageStop. The rest only lose the name.
 */
const UNNAMED: [RegExp, string][] = [
  [/Every (Claude Code|Codex) account that Automatic can use is stopped, as Settings say to at (\d+)% of the weekly limit\..*? New work can start when one resets, or when you raise or turn off that setting\.(?: You can also start a thread on another account\.)?/gs,
    "$1 is stopped, as Settings on the computer it runs on say to at $2% of the weekly limit. New work can start when the limit resets, or when you raise or turn off that setting."],
  [/(?:Automatic has no (?=.{1,20} account that's)|No (?=.{1,20} account can be used))(Claude Code|Codex) account .*? in Settings → General on the computer Nimis runs on\./g,
    "$1 has no sign-in ready for new threads. Check Settings → General on the computer Nimis runs on."],
  [new RegExp(`${ACCOUNT} (is turned off|needs its sign-in checked)`, "g"), "The $1 account this uses $2"],
  [new RegExp(`Nimis stopped ${ACCOUNT}'s threads: its`, "g"), "Threads using this $1 plan are stopped: its"],
  [new RegExp(ACCOUNT, "g"), "$1"],
];
export const withoutAccountNames = (text: string): string => UNNAMED.reduce((said, [named, unnamed]) => said.replace(named, unnamed), text);
const unnamedRow = (row: WatchDisplay): WatchDisplay => "github" in row ? row : { ...row, body: withoutAccountNames(row.body), ...(row.error && { error: withoutAccountNames(row.error) }) };

export class DesktopView {
  constructor(private readonly store: DesktopStore) {}

  /** Whether an id (a thread's, or a private assistant home's) must not be known elsewhere. */
  hidden = (id: unknown): boolean => typeof id === "string" && (this.store.isHiddenFromComputers(id) || this.store.isPrivateHome(id));

  /** Whether a file with this owner must not be seen elsewhere (see fileOwners.ts). */
  hidesOwner(owner: string): boolean {
    return owner === PRIVATE_OWNER || (this.store.hasHiddenThreads() && (owner === UNKNOWN_OWNER || this.hidden(owner)));
  }

  /** Whether `value` names a hidden thread anywhere in it. */
  mentions(value: unknown): boolean {
    if (value === undefined || !this.store.hasHiddenThreads()) return false;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return (text.match(ID) ?? []).some((id) => this.hidden(id.toLowerCase()));
  }

  thread(t: Thread): Thread {
    return {
      ...t,
      // Whether it was ever hidden is this computer's business.
      hideFromComputers: null,
      // The dashboard is this computer's own.
      questionMode: undefined,
      startedByAgent: undefined,
      suggestedReply: this.mentions(t.suggestedReply) ? undefined : t.suggestedReply,
      // Linked desktops don't know this computer's accounts.
      account: undefined,
      accountPinned: undefined,
      parentId: this.hidden(t.parentId) ? null : t.parentId,
      // Its folders include earlier ancestors', which can be hidden, and only a session here needs them and its files.
      forkedFrom: !t.forkedFrom || this.hidden(t.forkedFrom.threadId) ? null : { ...t.forkedFrom, cwds: [], files: undefined },
      error: this.mentions(t.error) ? HIDDEN_NOTE : t.error && withoutAccountNames(t.error),
      ...(t.watchedThreadIds && { watchedThreadIds: t.watchedThreadIds.filter((id) => !this.hidden(id)) }),
    };
  }

  /** Why something here failed or can't be done, without naming a hidden thread (see Rollbacks.checkFree) or an account. */
  problem(why: string): string {
    const text = withoutAccountNames(why);
    if (!this.store.hasHiddenThreads()) return text;
    return this.mentions(text) ? HIDDEN_NOTE : text.replace(OTHER_THREAD, "Another thread ");
  }

  /** A record by thread id, without hidden threads. */
  byThread<T>(all: Record<string, T>): Record<string, T> {
    return Object.fromEntries(Object.entries(all).filter(([id]) => !this.hidden(id)));
  }

  threads(all: Thread[]): Thread[] {
    return all.filter((t) => !this.hidden(t.id)).map((t) => this.thread(t));
  }

  approvals(all: ApprovalRequest[]): ApprovalRequest[] {
    return all.filter((r) => !this.hidden(r.threadId)).map((r) => this.approval(r));
  }

  approval(r: ApprovalRequest): ApprovalRequest {
    if (this.hidesCall(r.toolName, r.input)) return { ...r, input: { note: HIDDEN_NOTE } };
    const { effect } = r.input as { effect?: unknown };
    return r.toolName === NIMIS_TOOL + "relaunch_nimis" && typeof effect === "string" && this.store.hasHiddenThreads()
      ? { ...r, input: { ...r.input, effect: effect.replace(WORKING, " Other threads may be working") } } : r;
  }

  /** Not `ownTurns`: it's about messages that join a turn by themselves, and from there Steer is a choice. */
  queue(q: ThreadQueue): ThreadQueue {
    const { threadId, paused, lifts, heldUpdates, waitingForCreator, holdingForHandoff } = q;
    return {
      threadId, paused: paused && withoutAccountNames(paused), ...(lifts && { lifts }), ...(heldUpdates && { heldUpdates }), ...(waitingForCreator && { waitingForCreator }), ...(holdingForHandoff && { holdingForHandoff }),
      items: q.items.map((item) => this.queued(item)),
    };
  }

  /** Only these fields: a stored item also has where it came from, which can be a hidden thread's schedule. */
  private queued({ id, threadId, text, attachments, position, createdAt, editor, sending, staleSchedule, fromUser, origin }: QueuedMessage): QueuedMessage {
    const shown = this.hidesAnswers(origin?.dashboard) ? HIDDEN_ANSWERS : this.messageText(this.quotes(text));
    // Which of its names are plain text, by place, so editing it there keeps the rest. That's only right for the text as written.
    const resends = origin?.resends;
    const plainNames = shown === text ? origin?.plainNames : undefined;
    return {
      id, threadId, text: shown, attachments, position, createdAt, editor, sending, ...(staleSchedule && { staleSchedule }), ...(fromUser && shown === text && { fromUser }),
      ...((resends || plainNames) && { origin: { ...(resends && { resends }), ...(plainNames && { plainNames }) } }),
    };
  }

  events(all: StoredEvent[]): StoredEvent[] {
    return all.map((e) => this.event(e));
  }

  event<T extends EventContent>(e: T): T {
    const own = this.withoutAccounts(e);
    // A call starting the first hidden thread comes before there is one, and so do updates on that call.
    const event = e.event.kind !== "reply" && e.event.kind !== "user" && !this.store.hasHiddenThreads() ? own : this.content({ ...e, event: own });
    return event === e.event ? e : { ...e, event };
  }

  /** An event without this computer's accounts. */
  private withoutAccounts({ threadId, seq, event }: EventContent): ThreadEvent {
    if (event.kind === "error") return { ...event, text: withoutAccountNames(event.text) };
    if ((event.kind === "provider-switched" || event.kind === "rolled-back") && event.from) return { ...event, from: { provider: event.from.provider, model: event.from.model } } as typeof event;
    if (event.kind !== "tool-results" || !event.results.some((r) => r.text !== withoutAccountNames(r.text))) return event;
    return { ...event, results: event.results.map((r) => (this.store.toolCallInput(threadId, r.toolId, seq)?.name.startsWith(NIMIS_TOOL) ? { ...r, text: withoutAccountNames(r.text) } : r)) };
  }

  /** Which message began each turn, by thread and turn. That never changes once the turn has ended, and an open conversation asks often. */
  private openings = new Map<string, number | undefined>();

  /** What a thread's turns changed. Each is listed by the start of a message, too short to tell what it names, so the whole message is looked at. */
  turns(threadId: string, all: TurnChanges[]): TurnChanges[] {
    if (!this.store.hasHiddenThreads()) return all;
    return all.map((turn) => (turn.prompt === null ? turn : { ...turn, prompt: this.prompt(threadId, turn.seq) }));
  }

  /** The start of the message that began the turn `end` ended, as it's shown here. */
  private prompt(threadId: string, end: number): string | null {
    const key = `${threadId}:${end}`;
    if (!this.openings.has(key)) this.openings.set(key, this.store.turnMessage(threadId, end));
    const seq = this.openings.get(key);
    const message = seq === undefined ? undefined : this.store.getEvent(threadId, seq);
    const shown = message && this.event(message).event;
    return shown?.kind === "user" ? promptStart(shown.text.replace(`${HIDDEN_QUOTE}\n\n`, "").replace(`${HIDDEN_ITEM}\n\n`, "")) : null;
  }

  /** A message without what it quotes from hidden threads. */
  quotes(text: string): string {
    return withoutHiddenRefs(text, (id) => this.hidden(id.toLowerCase()), HIDDEN_QUOTE, this.store.hasHiddenThreads() ? HIDDEN_ITEM : undefined);
  }

  /** A message Nimis put together: a report on watched threads, or another thread's message and its sender. */
  messageText(text: string): string {
    if (isDashboardNote(text) && this.store.hasHiddenThreads()) return HIDDEN_ANSWERS;
    if (isNimisNote(text)) text = this.withoutAsks(withoutAccountNames(text).replace(WAITING_CALL, "$1."));
    if (!this.mentions(text)) {
      const briefing = text.indexOf(BRIEFING_CONTEXT_START);
      return briefing >= 0 && this.store.hasHiddenThreads() ? text.slice(0, briefing) + text.slice(briefing).replace(UNLISTED, "- … and more.") : text;
    }
    // What a scheduled follow-up adds to its prompt (see Scheduler.checkReady).
    text = text.replace(FOLLOW_UP, (all, lead: string, id: string) =>
      this.hidden(id) ? `${lead}a thread hidden from this computer` : all);
    const note = parseSenderNote(text);
    if (note && this.hidden(note.senderId)) return this.messageText(note.text);
    // A briefing's record of the project's threads quotes titles and errors, line breaks and all, so it goes as a whole.
    const briefing = text.indexOf(BRIEFING_CONTEXT_START);
    if (briefing >= 0) return text.slice(0, briefing) + HIDDEN_BRIEFING;
    if (!isNimisNote(text)) return text;
    const lines = watchNoteLines(text)?.filter((line) => !this.mentions(line)).map((line) => line.slice(2));
    return lines?.length ? frameWatchNote(lines) : HIDDEN_UPDATE;
  }

  private withoutAsks(text: string): string {
    return this.store.hasHiddenThreads() ? text.replace(ASKS, "$1") : text;
  }

  /** Whether a message's answers from the dashboard, which can name any thread by its title, stay here. */
  private hidesAnswers(answers: unknown): boolean {
    return !!answers && this.store.hasHiddenThreads();
  }

  private content({ threadId, seq, event }: EventContent): ThreadEvent {
    switch (event.kind) {
      case "user": {
        if (event.dashboardAnswers) {
          const { dashboardAnswers, ...rest } = event;
          // The empty list only says it brings answers, which are sent again from the dashboard here.
          if (!this.hidesAnswers(dashboardAnswers)) return { ...this.content({ threadId, seq, event: rest }) as typeof rest, dashboardAnswers: [] };
          const { plainNames: _, ...shown } = rest;
          return { ...shown, text: HIDDEN_ANSWERS, dashboardAnswers: [] };
        }
        const lead = this.hidden(event.delegatedBy);
        const written = this.quotes(event.text);
        const text = event.fromUser ? written : event.fromNimis && this.mentions(written) && !isNimisNote(written) ? HIDDEN_UPDATE : this.messageText(written);
        const rows = event.watchUpdates?.filter((row: WatchDisplay) => !this.mentions(row)).map(unnamedRow).map((row) => "request" in row && row.request
          ? { ...row, body: row.body.replace(WAITING_CALL, "$1."), request: row.request.replace(REQUEST, "$1.") } : "body" in row ? { ...row, body: this.withoutAsks(row.body) } : row);
        const scheduled = this.scheduled(event.scheduled);
        if (!lead && text === event.text && !rows && scheduled === event.scheduled) return event;
        const { delegatedBy, watchUpdates, plainNames, ...rest } = event;
        return { ...rest, text, ...(scheduled && { scheduled }), ...(delegatedBy && !lead && { delegatedBy }), ...(rows?.length && { watchUpdates: rows }) };
      }
      case "auto-answered":
        return this.hidden(event.byThread) ? { ...event, byThread: "hidden" } : event;
      case "reply": {
        const blocks = event.blocks.map((b) => {
          if (b.type === "text" && b.dashboardQuestionId) return { type: b.type, text: b.text, optionalQuestions: b.optionalQuestions };
          return b.type === "tool" && this.hidesCall(b.name, b.input, () => this.store.toolCallResult(threadId, b.id, seq)) ? { ...b, input: { note: HIDDEN_NOTE } } : b;
        });
        return blocks.some((b, i) => b !== event.blocks[i]) ? { ...event, blocks } : event;
      }
      case "tool-results": {
        const results = event.results.map((r) => this.toolResult(threadId, seq, r));
        return results.some((r, i) => r !== event.results[i]) ? { ...event, results } : event;
      }
      case "setup": {
        const text = this.hidden(this.store.getThread(threadId)?.forkedFrom?.threadId)
          ? event.text.replace(FORK, "Forked from a thread hidden from this computer.") : event.text;
        return text === event.text ? event : { ...event, text };
      }
      case "user-answer": {
        const choices = event.choices.map((c) => ({ ...c, answer: this.quotes(c.answer) }));
        return choices.some((c, i) => c.answer !== event.choices[i].answer) ? { ...event, choices } : event;
      }
      // Why can be about a hidden thread, which only the call would show, and no other desktop uses it.
      case "denied":
        return event.reason === undefined ? event : { kind: event.kind, toolUseId: event.toolUseId };
      // Where it went back to is listed as a turn is (see turns).
      case "rolled-back":
        return event.prompt === null ? event : { ...event, prompt: this.prompt(threadId, event.to) };
      case "error":
        return this.mentions(event.text) ? { ...event, text: HIDDEN_NOTE } : event;
      case "imported": {
        const message = this.content({ threadId, seq, event: event.message });
        return message === event.message ? event : { ...event, message: message as ImportedMessage };
      }
      default:
        return event;
    }
  }

  /** Whether a Nimis tool's input is about a hidden thread: one it names, or one it starts, by what the call answered or else asks for. */
  private hidesCall(name: string, input: unknown, answer: () => string | undefined = () => undefined): boolean {
    if (!name.startsWith(NIMIS_TOOL)) return false;
    if (this.mentions(input) || this.hidesOutcome(name)) return true;
    const { hideFromComputers, device, change } = (input ?? {}) as { hideFromComputers?: unknown; device?: unknown; change?: { action?: unknown } };
    if (name !== NIMIS_TOOL + "create_thread" && change?.action !== "fork") return false;
    const byDefault = device === undefined && this.store.getValue<boolean>("hideFromComputers") === true;
    const text = answer();
    if (text?.match(ID)) return this.mentions(text);
    return hideFromComputers === true || (byDefault && text === undefined);
  }

  private hidesOutcome(name: string, answer = ""): boolean {
    // Another tool's answer can quote such a call while it waits for approval (see approvalSummary).
    return (ABOUT_THREADS.some((tool) => name === NIMIS_TOOL + tool || answer.includes("Nimis · " + tool)) || quotesDashboard(answer)) && this.store.hasHiddenThreads();
  }

  /** A Nimis tool's answer, when it names a hidden thread or the call asked about one (whose answer may not repeat its id). */
  private toolResult(threadId: string, seq: number, r: ToolResult): ToolResult {
    const call = this.store.toolCallInput(threadId, r.toolId, seq);
    if (call?.name.startsWith(NIMIS_TOOL) && (this.mentions(r.text) || this.mentions(call.input) || this.hidesOutcome(call.name, r.text))) {
      const { images: _images, ...rest } = r;
      return { ...rest, text: HIDDEN_NOTE };
    }
    if (call?.name === NIMIS_TOOL + "get_usage" && this.store.hasHiddenThreads()) return { ...r, text: withoutOutcomes(r.text) };
    if (call?.name === NIMIS_TOOL + "list_projects") return { ...r, text: r.text.replace(ACTIVE, "$1null") };
    const text = this.quotes(r.text).replace(WATCHER, (all, lead: string, id: string) => (this.hidden(id) ? `${lead}hidden` : all));
    return text === r.text ? r : { ...r, text };
  }

  /** The schedule a message came from. One that's gone may have been a hidden thread's. */
  private scheduled(from: ScheduledInput | undefined): ScheduledInput | undefined {
    if (!from || !this.store.hasHiddenThreads()) return from;
    const schedule = this.store.getSchedule(from.id);
    return schedule && !this.hidesSchedule(schedule) ? from : { id: "hidden", name: null };
  }

  hidesSchedule(s: Pick<Schedule, "threadId" | "creatorId">): boolean {
    return this.hidden(s.threadId) || this.hidden(s.creatorId);
  }

  assignments(all: PrAssignment[]): PrAssignment[] {
    return all.filter((w) => !this.hidden(w.ownerId)).flatMap((w) => {
      const threadIds = w.threadIds.filter((id) => !this.hidden(id));
      return threadIds.length === w.threadIds.length ? [w] : threadIds.length ? [{ ...w, threadIds }] : [];
    });
  }
}
