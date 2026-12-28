// Queued messages go when the thread's turn ends, so a turn held open to wait for CI or a build slot holds
// them all up, a request to ship included. This asks the agent to end its turn once a message waits, at
// its next step, and to pick up afterwards what it put off. A message that waited before the turn began cuts
// only waits short: the turn is on the one ahead of it, such as a request to ship. The message itself stays in the queue, where
// order, edits, removal and pauses work as ever, so the agent is told only that there is one.
//
// Nothing is interrupted for it but waits: a call that waits for a slot returns (see SlotQueue.interrupt), and
// a Claude command that only watches CI goes on in the background. Codex can be told while a command runs.
// Any other command the agent waits for runs its course first.

import { NIMIS_NOTE } from "@shared/watchNote";
import type { AgentRecord } from "./runner";
import type { ReturnedCall } from "./slotRuns";

const YIELD = "A message is waiting for this turn to end. First do what this turn's own message asks, as far as you can without waiting. Then end your turn at a safe point. Don't start other work or stay to wait for CI, a build slot or a review. To hear about CI, use watch_thread with checks. You can go on with the rest after the message. Ignore this if it has already reached you.";
/** Tells the main agent, mid-turn, that a message waits. */
export const YIELD_NOTE = `${NIMIS_NOTE} ${YIELD}`;
/** Follows the result of a CI watch that Nimis moved to the background, which Claude Code says the user did. */
export const CI_MOVED_NOTE = `${NIMIS_NOTE} Nimis, not the user, moved this command to the background, where it goes on.`;
/** What request_slot answers while a message waits. */
export const slotYieldNote = (subagent: boolean) => subagent
  ? "Don't run the command yet. A message is waiting for the main agent's turn to end. Stop here and report what's left, so that it can end its turn. The place in line is kept."
  : "Don't run the command yet. A message is waiting for this turn to end. Get to a safe point and end your turn, without asking again or starting other work. You keep your place in line. Call request_slot again after the message if you still need the slot.";
/** Added when it gives a slot while a message waits. */
export const SLOT_YIELD_OR_RUN = " A message is waiting for the turn to end. If this run can wait until after it, release the slot instead.";
/** Goes along with the last message waiting after a turn that was asked to end. */
export const CONTINUE_NOTE = `${NIMIS_NOTE} You were asked to end an earlier turn because a message was waiting. Once you've dealt with this message, go on with the work you put off, unless something said since changes that. A build slot you were waiting for needs a new request_slot call.\n\n`;
/** Sent when no message waits any more: it was withdrawn, say. */
export const WITHDRAWN_NOTE = `${NIMIS_NOTE} You were asked to end your last turn for a message, and none is waiting now. Go on with the work you put off, if any.`;

const ARGS = String.raw`(?: +[\w./:=#@,-]+)*`;
/** Commands that do nothing but wait for GitHub's checks. Anything more, such as a merge after them, isn't one. */
const CI_WAIT = new RegExp(String.raw`^(?:cd +[\w./~-]+ *&& *)?gh +(?:run +watch${ARGS}|pr +checks(?=[^|;&]* --watch(?: |$))${ARGS})(?: +2>&1)?(?: *\| *(?:tail|head)(?: +-[\w]+(?: +\d+)?)?)?(?: *\|\| *true)?$`);
export const waitsForCi = (command: unknown): boolean => typeof command === "string" && command.length < 1000 && CI_WAIT.test(command.trim());

/** Which threads' main agents have been told of a message that waits, and which have work to go back to. */
export class TurnYields {
  /** The messages that waited in each thread's queue as its turn began. */
  private behind = new Map<string, Set<string>>();
  /** The threads told in their running turn. */
  private told = new Set<string>();
  /** The calls with which each thread's main agent watches CI, and whether Nimis moved each to the background. */
  private ciWaits = new Map<string, Map<string, boolean>>();
  private deferred: Set<string>;

  /** `saved` are the threads that had work to go back to before a restart. */
  constructor(saved: readonly string[], private readonly save: (threads: string[]) => void) {
    this.deferred = new Set(saved);
  }

  /** A turn starts, with these messages left in the queue. */
  turnStarted(threadId: string, queue: readonly string[]): void {
    this.behind.set(threadId, new Set(queue));
  }

  /** The main agent hears that a message waits. Whether it hadn't in this turn. */
  tell(threadId: string): boolean {
    return !this.told.has(threadId) && !!this.told.add(threadId);
  }

  /** What to tell the main agent now that `returned` did, if anything, given the messages that wait. */
  takeNote(threadId: string, waiting: readonly string[], returned?: ReturnedCall): string | undefined {
    const moved = !!returned?.background && this.ciWaits.get(threadId)?.get(returned.id);
    if (moved && !waiting.length) return CI_MOVED_NOTE;
    const news = (moved || waiting.some((id) => !this.behind.get(threadId)?.has(id))) && this.tell(threadId);
    // Said again of a command that was moved for it.
    return moved ? `${CI_MOVED_NOTE} ${YIELD}` : news ? YIELD_NOTE : undefined;
  }

  /** A message left the queue for the agent, into the running turn if there is one. It's told again if more wait. */
  delivered(threadId: string): void {
    this.told.delete(threadId);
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

  /** Whether the thread was asked to end its turn, or did and hasn't been told to go on. */
  yielding(threadId: string): boolean {
    return this.told.has(threadId) || this.deferred.has(threadId);
  }

  /** The thread's turn ended. One that failed or was stopped leaves what comes next to the user. */
  turnEnded(threadId: string, ok: boolean): void {
    const told = this.told.has(threadId);
    this.sessionEnded(threadId);
    if (!ok) this.forget(threadId);
    else if (told && !this.deferred.has(threadId)) this.save([...this.deferred.add(threadId)]);
  }

  /** Whether the thread has put off work it's still to be told to go on with. It's told now. */
  takeDeferred(threadId: string): boolean {
    if (!this.deferred.delete(threadId)) return false;
    this.save([...this.deferred]);
    return true;
  }

  sessionEnded(threadId: string): void {
    this.behind.delete(threadId);
    this.told.delete(threadId);
    this.ciWaits.delete(threadId);
  }

  /** What the thread put off is no longer its to go on with: it was stopped, rolled back, settled, deleted or given a new session. */
  forget(threadId: string): void {
    this.sessionEnded(threadId);
    this.takeDeferred(threadId);
  }
}
