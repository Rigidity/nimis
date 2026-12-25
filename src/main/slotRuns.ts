// The runs slots are for: a slot covers one heavy command, and is freed when that command ends.
//
// Nimis sees when a command starts and ends, for both providers and their sub-agents, but not how heavy it
// is. So the run is any command the slot's agent starts once it has it that lasts SLOT_RUN_MS: shorter ones,
// such as git status, don't use it up.
//
// It can't see a command detached with & or nohup, or one a sub-agent runs on its parent's slot. The slot
// then lasts until it's released, the turn ends, or another command of its agent's lasts that long, which may
// be while the unseen one still runs. Nor does Claude Code say when a command the user moved to the
// background has ended, which keeps the slot until it's released or the turn ends.

import { NIMIS_NOTE } from "@shared/watchNote";
import type { AgentRecord } from "./runner";
import { slotFreedNote } from "./slots";

/**
 * How long a command runs for a slot to count as used. Of the commands run while holding slots on one Mac,
 * 79% of builds and tests took this long, and 3% of git, grep and the like.
 */
export const SLOT_RUN_MS = 5_000;

/** The tools that run commands, or may: another server's could be building. */
const RUNS_COMMANDS = /^(Bash|PowerShell|Monitor)$|^mcp__(?!nimis(-browser)?__)/;
/** Of those, the ones whose result, or Claude Code's hook, says whether the command goes on. Codex's are named Bash too. */
const SHELL = /^(Bash|PowerShell)$/;
const REQUEST_SLOT = "mcp__nimis__request_slot";

/** What it needs of the backend's tasks: those running, by id. */
type Tasks = ReadonlyMap<string, { subagent: boolean; toolUseId?: string; backgrounded: boolean }>;

/** A tool call that returned, as Claude Code's hook tells it. */
export interface ReturnedCall {
  id: string;
  /** Whether it ran a command that goes on in the background. */
  background: boolean;
  /** How long it ran, without any wait for approval. */
  ms?: number;
}

interface Holder {
  /** The sub-agent that asked for the slot (its own call's id), or undefined for the main agent. */
  agent: string | undefined;
  /** Whether its session is Claude Code's, which tells `returned` of each command that ran, and can be told things for a sub-agent. */
  hooked: boolean;
  /** The tasks already running when it got the slot. */
  before: ReadonlySet<string>;
  /** The commands it started since that still run, by call. */
  running: Map<string, { since: number; shell: boolean; background: boolean }>;
  /** Whether one that ended lasted long enough to be what the slot was for. */
  used: boolean;
}

export class SlotRuns {
  private holders = new Map<string, Holder>();
  /** The sub-agents whose request_slot calls are open, by call. */
  private asking = new Map<string, string>();
  /** What to tell each thread's agent, or the sub-agent that asked for the slot. */
  private notes = new Map<string, { text: string; agent?: string }>();

  /** `free` frees the slot the thread holds, and returns its id, or null if it holds none. */
  constructor(private readonly now: () => number, private readonly free: (threadId: string) => string | null) {}

  /** The thread got a slot, which the tool call `toolUseId` asked for. */
  granted(threadId: string, tasks: Tasks, hooked: boolean, toolUseId?: string): void {
    this.holders.set(threadId, { agent: this.asking.get(toolUseId ?? ""), hooked, before: new Set(tasks.keys()), running: new Map(), used: false });
    this.notes.delete(threadId);
  }

  /** Whether the task was already running when the thread got its slot. */
  startedBefore(threadId: string, taskId: string): boolean {
    return !!this.holders.get(threadId)?.before.has(taskId);
  }

  /** Follows the thread's commands, and frees its slot once the run it was for has ended. `tasks` are those running before the record. */
  record(threadId: string, record: AgentRecord, tasks: Tasks): void {
    if (record.kind === "reply" && record.agent) {
      for (const b of record.blocks) if (b.type === "tool" && b.name === REQUEST_SLOT) this.asking.set(b.id, record.agent);
    } else if (record.kind === "tool-results") for (const { toolId } of record.results) this.asking.delete(toolId);
    const holder = this.holders.get(threadId);
    if (!holder) return;
    if (record.kind === "reply" && record.agent === holder.agent) {
      for (const b of record.blocks) if (b.type === "tool" && RUNS_COMMANDS.test(b.name)) holder.running.set(b.id, { since: this.now(), shell: SHELL.test(b.name), background: false });
    } else if (record.kind === "tool-results") {
      // A Monitor's or another server's call may go on as a task. For a shell command the tasks don't tell:
      // Codex still lists one there when its result says it ended. Claude Code's hook does (see returned).
      for (const { toolId } of record.results) {
        const command = holder.running.get(toolId);
        if (!command || (command.shell ? command.background : [...tasks.values()].some((t) => t.backgrounded && t.toolUseId === toolId))) continue;
        // One the hook didn't tell of never ran: it was denied, say.
        this.end(holder, toolId, command.shell && holder.hooked ? 0 : undefined);
      }
    } else if (record.kind === "task" && (record.change === "ended" || (record.change === "updated" && ["completed", "failed", "stopped"].includes(record.status ?? "")))) {
      // Claude Code's update doesn't name the call.
      this.end(holder, record.toolId ?? tasks.get(record.taskId)?.toolUseId);
    }
    this.settle(threadId, holder);
  }

  /** As `record`, for a call whose result is about to be recorded. */
  returned(threadId: string, { id, background, ms }: ReturnedCall): void {
    const holder = this.holders.get(threadId);
    const command = holder?.running.get(id);
    if (!holder || !command?.shell) return;
    if (background) command.background = true;
    else this.end(holder, id, ms);
    this.settle(threadId, holder);
  }

  /** Frees the slot if a command long enough has ended, with nothing its agent started since still running. */
  private settle(threadId: string, holder: Holder): void {
    if (holder.used && !holder.running.size) this.freed(threadId, this.free(threadId) ?? undefined);
  }

  /** The command's call was approved or denied, so it starts only now, if at all. */
  decided(threadId: string, toolUseId: string): void {
    const command = this.holders.get(threadId)?.running.get(toolUseId);
    if (command) command.since = this.now();
  }

  private end(holder: Holder, toolUseId: string | undefined, ms?: number): void {
    const command = toolUseId === undefined ? undefined : holder.running.get(toolUseId);
    if (!command) return;
    holder.running.delete(toolUseId!);
    if ((ms ?? this.now() - command.since) >= SLOT_RUN_MS) holder.used = true;
  }

  /** The thread no longer holds its slot. With `slotId`, its run ended, which its agent is to be told. */
  freed(threadId: string, slotId?: string): void {
    const holder = this.holders.get(threadId);
    this.holders.delete(threadId);
    // Codex can't be told anything for a sub-agent, so its main agent is.
    if (slotId) this.notes.set(threadId, { text: `${NIMIS_NOTE} ${slotFreedNote(slotId)}`, agent: holder?.hooked ? holder.agent : undefined });
  }

  /**
   * What to tell the thread's main agent, or its sub-agent with the task id `agentId`, once, if anything.
   * It's for the sub-agent that asked for the slot while that one works, and the main agent otherwise.
   */
  takeNote(threadId: string, tasks: Tasks, agentId?: string): string | undefined {
    const note = this.notes.get(threadId);
    if (!note) return undefined;
    const asked = note.agent && [...tasks].find(([, t]) => t.subagent && t.toolUseId === note.agent)?.[0];
    if ((asked || undefined) !== agentId) return undefined;
    this.notes.delete(threadId);
    return note.text;
  }

  /** The thread's session ended. */
  ended(threadId: string): void {
    this.holders.delete(threadId);
    this.notes.delete(threadId);
  }
}
