// Queued messages go when the thread's turn ends, so a turn held open to wait for CI or a build slot holds
// them all up, a request to ship included. This asks the agent to end its turn once a message arrives, and
// reminds it of the rest with the last message that waits. One from before the turn cuts only waits short, as
// the turn may be on an earlier one, such as that request. The agent is told only that there is a message.
//
// Nothing is interrupted but waits: a call for a slot returns (see SlotQueue.interrupt), and a Claude command
// that only watches CI goes on in the background, also for a message steered into the turn. All of this lives only in memory.

import type { ThreadEvent } from "@shared/types";
import { NIMIS_NOTE } from "@shared/watchNote";
import type { AgentRecord } from "./runner";
import type { ReturnedCall } from "./slotRuns";

const YIELD = "A message is waiting for this turn to end. First do what this turn's own message asks, as far as you can without waiting. Then end your turn at a safe point, and say what's left. Don't start other work or stay to wait for CI, a build slot or a review. To hear about CI, use watch_thread with checks. Ignore this if the waiting message has already reached you.";
/** Tells the main agent, mid-turn, that a message waits. */
export const YIELD_NOTE = `${NIMIS_NOTE} ${YIELD}`;
/** Follows the result of a CI watch that Nimis moved to the background, which Claude Code says the user did. */
export const CI_MOVED_NOTE = `${NIMIS_NOTE} Nimis, not the user, moved this command to the background, where it goes on.`;
/** What request_slot answers while a message waits. */
export const slotYieldNote = (subagent: boolean) => subagent
  ? "Don't run the command yet. A message is waiting for the main agent's turn to end. Stop here and report what's left, so that it can end its turn. The place in line is kept."
  : "Don't run the command yet. A message is waiting for this turn to end. First do what this turn's own message asks, as far as you can without the slot. Then end your turn at a safe point, and say what's left, without asking again or starting other work. You keep your place in line until the waiting messages are dealt with.";
/** Goes along with the last message waiting after a turn that was asked to end. */
export const CONTINUE_NOTE = `${NIMIS_NOTE} You were asked to end an earlier turn because a message was waiting. Once you've dealt with this message, go on with the work that turn left, unless something said since changes that.`;

const ARGS = String.raw`(?: +[\w./:=#@,-]+)*`;
/** Commands that do nothing but wait for GitHub's checks. Anything more, such as a merge after them, isn't one. */
const CI_WAIT = new RegExp(String.raw`^(?:cd +[\w./~-]+ *&& *)?gh +(?:run +watch${ARGS}|pr +checks(?=[^|;&]* --watch(?: |$))${ARGS})(?: +2>&1)?(?: *\| *(?:tail|head)(?: +-[\w]+(?: +\d+)?)?)?(?: *\|\| *true)?$`);
export const waitsForCi = (command: unknown): boolean => typeof command === "string" && CI_WAIT.test(command.trim());

/** Work that a turn left as it was asked to end: when the user directly gave it, if they did. */
export interface Left {
  directAt: number | null;
}

/** Follows a main agent's steps. Claude Code reads what was sent into the turn once every call of a step has returned. */
export class Steps {
  private calls = new Set<string>();

  /** Whether `event`, the next one, ends a step, if only as its turn ends. */
  ended(event: ThreadEvent): boolean {
    // Calls that a turn or session left unfinished never return.
    const ended = event.kind === "turn-end" && !event.agent;
    if (ended || event.kind === "error" || event.kind === "resumed") this.calls.clear();
    if (ended) return true;
    if (event.kind === "reply" && !event.agent) for (const b of event.blocks) if (b.type === "tool") this.calls.add(b.id);
    if (event.kind !== "tool-results" || event.agent) return false;
    for (const { toolId } of event.results) this.calls.delete(toolId);
    return !this.calls.size;
  }
}

/** Which threads' main agents have been told in their turn of a message that waits, and which are to be reminded of the rest. */
export class TurnYields {
  /** The messages that waited in the queue as the running turn began. */
  private behind = new Map<string, string[]>();
  /** Whose turns were asked to end, and whether the agent still knows of the message (see steered). */
  private told = new Map<string, boolean>();
  /** Threads whose turn took in a message that the agent has had no step to read since. */
  private steers = new Set<string>();
  private steps = new Map<string, Steps>();
  private left = new Map<string, Left>();
  /** The calls with which each thread's main agent watches CI, and whether Nimis moved each to the background. */
  private ciWaits = new Map<string, Map<string, boolean>>();

  /** A turn starts, with these messages in the queue. Only others are news to it. */
  turnStarted(threadId: string, behind: string[]): void {
    this.behind.set(threadId, behind);
    // The last message went without the reminder, as a slash command does.
    if (!behind.length) this.left.delete(threadId);
  }

  /** The main agent hears that a message waits. Whether it hadn't in this turn. */
  tell(threadId: string): boolean {
    return !this.told.get(threadId) && !!this.told.set(threadId, true);
  }

  /** A message was added to the turn. The agent can take it for the one it was told of, so it's told again of any other. */
  steered(threadId: string): void {
    if (this.told.has(threadId)) this.told.set(threadId, false);
    this.steers.add(threadId);
  }

  unreadSteer(threadId: string): boolean {
    return this.steers.has(threadId);
  }

  /** What to tell the main agent now that `returned` did, if anything, given the messages that wait. */
  takeNote(threadId: string, waiting: readonly string[], returned?: ReturnedCall): string | undefined {
    if (returned?.background && this.ciWaits.get(threadId)?.get(returned.id)) {
      if (!waiting.length) return CI_MOVED_NOTE;
      this.tell(threadId);
      return `${CI_MOVED_NOTE} ${YIELD}`;
    }
    const news = waiting.some((id) => !this.behind.get(threadId)?.includes(id));
    return news && this.tell(threadId) ? YIELD_NOTE : undefined;
  }

  /** Follows the main agent's steps and CI watches. */
  record(threadId: string, record: AgentRecord): void {
    const steps = this.steps.get(threadId) ?? new Steps();
    this.steps.set(threadId, steps);
    if (steps.ended(record)) this.steers.delete(threadId);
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

  /** The turn, or its session, ended. `left` is what it was on, unless it failed, was stopped or was called off. */
  turnEnded(threadId: string, left?: Left): void {
    if (this.told.delete(threadId) && left) this.left.set(threadId, { directAt: left.directAt ?? this.left.get(threadId)?.directAt ?? null });
    this.behind.delete(threadId);
    this.steers.delete(threadId);
    this.steps.delete(threadId);
    this.ciWaits.delete(threadId);
  }

  /** What to remind the agent of with the last message that waits, once. */
  takeLeft(threadId: string): Left | undefined {
    const left = this.left.get(threadId);
    this.left.delete(threadId);
    return left;
  }

  /** The thread was stopped, say, so there's nothing to remind its agent of. That goes for its running turn too, which can still end well. */
  forget(threadId: string): void {
    this.told.delete(threadId);
    this.left.delete(threadId);
  }
}
