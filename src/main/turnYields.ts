// Queued messages go when the thread's turn ends, so a turn held open to wait for CI or a build slot holds
// them all up, a request to ship included. This asks the agent to end its turn once a message arrives, and
// has it pick up afterwards what it put off. A message that waited before the turn began cuts only waits
// short, as the turn may be on an earlier one, such as that request. Messages stay in the queue, where order,
// edits, removal and pauses work as ever, so the agent is told only that there is one.
//
// Nothing is interrupted for it but waits: a call that waits for a slot returns (see SlotQueue.interrupt), and
// a Claude command that only watches CI goes on in the background. Codex can be told while a command runs.
// Any other command the agent waits for runs its course first.

import { NIMIS_NOTE } from "@shared/watchNote";
import type { AgentRecord } from "./runner";
import type { ReturnedCall } from "./slotRuns";

const YIELD = "A message is waiting for this turn to end. First do what this turn's own message asks, as far as you can without waiting. Then end your turn at a safe point. Don't start other work or stay to wait for CI, a build slot or a review. To hear about CI, use watch_thread with checks. Nimis tells you when to go on with the rest. Ignore this if the waiting message has already reached you.";
/** Tells the main agent, mid-turn, that a message waits. */
export const YIELD_NOTE = `${NIMIS_NOTE} ${YIELD}`;
/** Follows the result of a CI watch that Nimis moved to the background, which Claude Code says the user did. */
export const CI_MOVED_NOTE = `${NIMIS_NOTE} Nimis, not the user, moved this command to the background, where it goes on.`;
/** What request_slot answers while a message waits. */
export const slotYieldNote = (subagent: boolean) => subagent
  ? "Don't run the command yet. A message is waiting for the main agent's turn to end. Stop here and report what's left, so that it can end its turn. The place in line is kept."
  : "Don't run the command yet. A message is waiting for this turn to end. First do what this turn's own message asks, as far as you can without the slot. Then end your turn at a safe point, without asking again or starting other work. You keep your place in line. Call request_slot again once you go on, if you still need the slot.";
/** Goes along with the last message waiting after a turn that was asked to end. */
export const CONTINUE_NOTE = `${NIMIS_NOTE} You were asked to end an earlier turn because a message was waiting. Once you've dealt with this message, go on with the work you put off, unless something said since changes that.\n\n`;
/** Sent when none could take that along: it was withdrawn, came from someone else, or waits for a snooze to end. */
export const GO_ON_NOTE = `${NIMIS_NOTE} You were asked to end an earlier turn because a message was waiting. Go on now with the work you put off, if any is left, unless something said since changes that.`;

const PARTS = { direct: "what the user asked for in messages they wrote", other: "what the user didn't ask for in messages they wrote", conflict: "resolving the merge conflict" };
/** The agent put off all of it, so it has to know which part isn't to be gone on with. */
const leaveOut = (work?: Deferred) => work?.dropped?.length ? ` Of that earlier work, leave out ${work.dropped.map((part) => PARTS[part]).join(", and ")}: that was called off, or has a turn of its own.` : "";
export const continueNote = (work?: Deferred): string => `${CONTINUE_NOTE.trimEnd()}${leaveOut(work)}\n\n`;
export const goOnNote = (work?: Deferred): string => GO_ON_NOTE + leaveOut(work);

/** Goes along with a message added to the turn, once none waits that the agent was asked to end it for. */
export const STAY_NOTE = `${NIMIS_NOTE} No message is waiting for this turn to end any more. Go on with your work, unless this one changes that.\n\n`;

const ARGS = String.raw`(?: +[\w./:=#@,-]+)*`;
/** Commands that do nothing but wait for GitHub's checks. Anything more, such as a merge after them, isn't one. */
const CI_WAIT = new RegExp(String.raw`^(?:cd +[\w./~-]+ *&& *)?gh +(?:run +watch${ARGS}|pr +checks(?=[^|;&]* --watch(?: |$))${ARGS})(?: +2>&1)?(?: *\| *(?:tail|head)(?: +-[\w]+(?: +\d+)?)?)?(?: *\|\| *true)?$`);
export const waitsForCi = (command: unknown): boolean => typeof command === "string" && command.length < 1000 && CI_WAIT.test(command.trim());

/** Work a thread put off: when the user gave it that directly, and whether any came from elsewhere. An assistant hears only of the latter. */
export interface Deferred {
  direct?: number;
  other?: true;
  /** It was resolving a PR's conflict, which lasts only as long as that attempt. */
  conflict?: true;
  /** The parts put off with these that the thread isn't to go on with, or not in the same turn. */
  dropped?: Part[];
  /** The messages it's from, each with the part it belongs to, for the dashboard to know what's still on its way. */
  messages?: Record<string, Part>;
}
type Part = "direct" | "other" | "conflict";
/** The work without what has none of its parts left, if any is left at all. */
const tidy = (work?: Deferred): Deferred | undefined => {
  if (!work?.direct && !work?.other && !work?.conflict) return;
  const dropped = work.dropped?.filter((part) => !work[part]);
  const messages = Object.entries(work.messages ?? {}).filter(([, part]) => work[part]);
  return { ...work, dropped: dropped?.length ? dropped : undefined, messages: messages.length ? Object.fromEntries(messages) : undefined };
};
/** Both, with the later one's word on what they share. */
const joined = (a?: Deferred, b?: Deferred): Deferred => ({ ...a, ...b, messages: { ...a?.messages, ...b?.messages } });

/** What's kept of a thread over a restart. */
export interface Yield {
  /** The messages that waited in the queue as the running turn began. */
  behind?: string[];
  /** The main agent was told in its running turn that a message waits. */
  told?: true;
  /** The running turn's work was called off, so none of it is put off. */
  calledOff?: true;
  putOff?: Deferred;
  /** The running turn goes on with what was put off. */
  takenAlong?: true;
  /** What the running turn, which has no other message, goes on with. */
  goingOn?: Deferred;
}

/** Which threads' main agents have been told of a message that waits, and which have work to go back to. */
export class TurnYields {
  /** The threads told in the running turn by this run of Nimis. A turn resumed after a restart is told again. */
  private heard = new Set<string>();
  /** The calls with which each thread's main agent watches CI, and whether Nimis moved each to the background. */
  private ciWaits = new Map<string, Map<string, boolean>>();

  /** `save` keeps `threads` over a restart. */
  constructor(private readonly threads: Record<string, Yield>, private readonly save: (threads: Record<string, Yield>) => void) {}

  private set(threadId: string, next: Yield): void {
    // Without what's undefined or empty.
    const kept = JSON.parse(JSON.stringify({ ...next, putOff: tidy(next.putOff), goingOn: tidy(next.goingOn) })) as Yield;
    if (!kept.behind?.length) delete kept.behind;
    if (JSON.stringify(kept) === JSON.stringify(this.threads[threadId] ?? {})) return;
    if (Object.keys(kept).length) this.threads[threadId] = kept;
    else delete this.threads[threadId];
    this.save(this.threads);
  }

  /** The threads that put off work and aren't on it again. */
  threadsWithWork(): string[] {
    return Object.keys(this.threads).filter((id) => this.deferredWork(id));
  }

  /** What the thread put off and isn't on again. */
  deferredWork(threadId: string): Deferred | undefined {
    const { putOff, takenAlong } = this.threads[threadId] ?? {};
    return takenAlong ? undefined : putOff;
  }

  /** A turn starts, with these messages in the queue. Only others are news to it. */
  turnStarted(threadId: string, behind: string[]): void {
    this.heard.delete(threadId);
    this.set(threadId, { behind, putOff: this.deferredWork(threadId) });
  }

  /** Has the main agent told of any message that waits, one from before the turn too. */
  allNews(threadId: string): void {
    this.set(threadId, { ...this.threads[threadId], behind: undefined });
  }

  /** The main agent hears that a message waits. Whether it hadn't in this turn. */
  tell(threadId: string): boolean {
    if (this.heard.has(threadId)) return false;
    this.heard.add(threadId);
    this.set(threadId, { ...this.threads[threadId], told: true });
    return true;
  }

  /** What to tell the main agent now that `returned` did, if anything, given the messages that wait. */
  takeNote(threadId: string, waiting: readonly string[], returned?: ReturnedCall): string | undefined {
    if (returned?.background && this.ciWaits.get(threadId)?.get(returned.id)) {
      if (!waiting.length) return CI_MOVED_NOTE;
      this.tell(threadId);
      return `${CI_MOVED_NOTE} ${YIELD}`;
    }
    const news = waiting.some((id) => !this.threads[threadId]?.behind?.includes(id));
    return news && this.tell(threadId) ? YIELD_NOTE : undefined;
  }

  /** Whether the agent was asked to end its running turn. It isn't any more. */
  takeBack(threadId: string): boolean {
    const { told, ...rest } = this.threads[threadId] ?? {};
    this.heard.delete(threadId);
    this.set(threadId, rest);
    return !!told;
  }

  /** Has the main agent told again: a message that isn't the one it was told of reached it. */
  tellAgain(threadId: string): void {
    this.heard.delete(threadId);
  }

  /** The running turn's work was called off, or the user has since given it more. */
  callOff(threadId: string, off: boolean): void {
    this.set(threadId, { ...this.threads[threadId], calledOff: off || undefined });
  }

  /** Follows the main agent's CI watches. */
  record(threadId: string, record: AgentRecord): void {
    if (record.kind === "reply" && !record.agent) {
      for (const b of record.blocks) {
        if (b.type !== "tool" || b.name !== "Bash" || !waitsForCi((b.input as { command?: unknown } | null)?.command)) continue;
        this.ciWaits.set(threadId, (this.ciWaits.get(threadId) ?? new Map()).set(b.id, false));
      }
    } else if (record.kind === "tool-results") {
      const waits = this.ciWaits.get(threadId);
      for (const { toolId } of record.results) if (waits?.delete(toolId) && !waits.size) this.ciWaits.delete(threadId);
    }
  }

  /** Moves the CI watches that `holdsTurn` says run in the foreground to the background with `move`, which says whether it could. */
  moveCiWaits(threadId: string, holdsTurn: (toolUseId: string) => boolean, move: (toolUseId: string) => Promise<boolean>): void {
    const waits = this.ciWaits.get(threadId);
    for (const [id, moved] of waits ?? []) {
      if (moved || !holdsTurn(id)) continue;
      // Before asking, as the call can return before the answer comes.
      waits!.set(id, true);
      const failed = () => void (waits!.has(id) && waits!.set(id, false));
      move(id).then((ok) => ok || failed(), failed);
    }
  }

  /**
   * The thread's turn, or its session, ended, on `work`. One that isn't `ok`, as it failed or was stopped, leaves what it was on
   * to the user. What it went on with comes back if it was `stopped`, as a message was sent now: any other stop has dealt with that.
   */
  turnEnded(threadId: string, ok: boolean, work: Deferred = {}, stopped = false): void {
    const { told, calledOff, goingOn, putOff } = this.threads[threadId] ?? {};
    // One that ended well all the same, without being asked to, is done with it.
    const all = joined(goingOn, putOff);
    const left = stopped && (!ok || told) ? all : this.deferredWork(threadId);
    this.heard.delete(threadId);
    this.set(threadId, { putOff: told && ok && !stopped && !calledOff ? joined(all, work) : left });
    this.ciWaits.delete(threadId);
  }

  /** What the thread put off, though its turn may be on that again. */
  putOff(threadId: string): Deferred | undefined {
    return this.threads[threadId]?.putOff;
  }

  /** Whether what this message asked for was put off, and isn't done yet: the running turn may be on it again. Without one, whether anything was. */
  unfinished(threadId: string, message: string | null): boolean {
    const { putOff, goingOn } = this.threads[threadId] ?? {};
    return message === null ? !!(putOff ?? goingOn) : !!(putOff?.messages?.[message] ?? goingOn?.messages?.[message]);
  }

  /** Whether the thread's turn, perhaps one still to be resumed, goes on with what the user gave it directly. */
  onDirect(threadId: string): boolean {
    const { putOff, takenAlong, goingOn } = this.threads[threadId] ?? {};
    return !!(goingOn?.direct || (takenAlong && putOff?.direct));
  }

  /** The thread's turn goes on with all it put off. */
  takeAlong(threadId: string): void {
    this.set(threadId, { ...this.threads[threadId], takenAlong: true });
  }

  /** The thread's turn, which has just started, goes on with this much of what it put off, and with nothing else. */
  goOn(threadId: string, work: Deferred): void {
    for (const part of ["direct", "other", "conflict"] as const) if (work[part]) this.without(threadId, part);
    this.set(threadId, { ...this.threads[threadId], goingOn: work });
  }

  /** The turn that went on with what was put off doesn't any more: its message went back to the queue, say. */
  putBack(threadId: string): void {
    this.set(threadId, { ...this.threads[threadId], takenAlong: undefined });
  }

  /** The thread's turn was cut off for good. What it went on with is the user's to take up, as after one that failed. */
  leave(threadId: string): void {
    this.set(threadId, { ...this.threads[threadId], putOff: this.deferredWork(threadId), takenAlong: undefined, goingOn: undefined });
  }

  /** Whether the thread's turn, perhaps one a restart cut off, goes on with what it had put off. */
  goesOn(threadId: string): boolean {
    return !!this.threads[threadId]?.takenAlong;
  }

  /** One part of what the thread put off is no longer to go on with: it's on it, or it's off. */
  without(threadId: string, part: Part): void {
    const work = this.threads[threadId]?.putOff;
    if (work?.[part]) this.set(threadId, { ...this.threads[threadId], putOff: { ...work, [part]: undefined, dropped: [...(work.dropped ?? []), part] } });
  }

  /** Clears what the thread put off, except what the user gave it directly if that's to be `kept`, and that it was told of a message. */
  forget(threadId: string, kept = false): void {
    this.heard.delete(threadId);
    if (kept) for (const part of ["other", "conflict"] as const) this.without(threadId, part);
    this.set(threadId, { behind: this.threads[threadId]?.behind, putOff: kept ? this.deferredWork(threadId) : undefined });
  }
}
