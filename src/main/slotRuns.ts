// The runs slots are for: a slot covers one heavy command, and is freed when that command ends.
//
// Nimis sees when a command starts and ends, for both providers and their sub-agents, but not how heavy it
// is. So the run is any command the slot's agent starts once it has it that lasts SLOT_RUN_MS: shorter ones,
// such as git status, don't use it up.
//
// It can't see a command detached with & or nohup, and doesn't count one a sub-agent runs on its parent's
// slot. The slot then lasts until it's released, the turn ends, or another command of its agent's lasts that
// long, which may be while the first still runs. Nor does Claude Code say when a command the user moved to
// the background has ended, which keeps the slot until it's released or the turn ends.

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
type Tasks = ReadonlyMap<string, { active: boolean; subagent: boolean; toolUseId?: string }>;

/** A tool call that returned, as Claude Code's hook tells it. */
export interface ReturnedCall {
  id: string;
  /** Whether it ran a command that goes on in the background. */
  background: boolean;
  /** How long it ran, without any wait for approval. */
  ms?: number;
}

interface Holder {
  slotId: string;
  /** The sub-agent that asked for the slot (its own call's id), or undefined for the main agent. */
  agent: string | undefined;
  /** Whether its session is Claude Code's, which tells `returned` of each command that ran, and can be told things for a sub-agent. */
  hooked: boolean;
  /** The tasks already running when it got the slot. */
  before: ReadonlySet<string>;
  /** The commands it started since that still run, by call. */
  running: Map<string, { since: number; command: string; output?: string; shell: boolean; background: boolean; ms?: number }>;
  /** Whether one that ended lasted long enough to be what the slot was for, or the sub-agent has ended. */
  used: boolean;
}

/** The sub-agent to tell that the slot was freed, or undefined for the main agent, as Codex can't be told anything for a sub-agent. */
const toldFor = (holder: Holder) => (holder.hooked ? holder.agent : undefined);

export class SlotRuns {
  private holders = new Map<string, Holder>();
  /** The sub-agents whose request_slot calls are open, by call. */
  private asking = new Map<string, string>();
  /** What to tell each thread's agent, or the sub-agent that asked for the slot. */
  private notes = new Map<string, { text: string; agent: string | undefined }[]>();

  constructor(
    private readonly now: () => number,
    private readonly tasksOf: (threadId: string) => Tasks,
    /** Gives back the thread's slot. False if it no longer holds it. */
    private readonly release: (threadId: string, slotId: string) => boolean,
  ) {}

  /** The sub-agent whose open request_slot call this is, or undefined for the main agent's. */
  askedBy(toolUseId?: string): string | undefined {
    return this.asking.get(toolUseId ?? "");
  }

  /** The thread got a slot, which the tool call `toolUseId` asked for. */
  granted(threadId: string, slotId: string, hooked: boolean, toolUseId?: string): void {
    const holder: Holder = { slotId, agent: this.askedBy(toolUseId), hooked, before: new Set(this.tasksOf(threadId).keys()), running: new Map(), used: false };
    this.holders.set(threadId, holder);
    this.notes.set(threadId, (this.notes.get(threadId) ?? []).filter((note) => note.agent !== toldFor(holder)));
  }

  commands(threadId: string, slotId: string) {
    const holder = this.holders.get(threadId);
    if (holder?.slotId !== slotId) return [];
    return [...holder.running].map(([toolId, { command, output }]) => ({ toolId, command, output }));
  }

  /** Whether anything started with the thread's slot still runs, for which the slot outlasts the turn. */
  goesOn(threadId: string): boolean {
    const holder = this.holders.get(threadId);
    if ([...this.tasksOf(threadId)].some(([id, task]) => task.active && !holder?.before.has(id))) return true;
    // Codex lists only its main agent's commands, so one a sub-agent left running has no task.
    return !!holder?.agent && !holder.hooked && holder.running.size > 0;
  }

  /** Follows the thread's commands, and frees its slot once the run it was for has ended. Comes before the record changes its tasks. */
  record(threadId: string, record: AgentRecord): void {
    if (record.kind === "reply" && record.agent) {
      for (const b of record.blocks) if (b.type === "tool" && b.name === REQUEST_SLOT) this.asking.set(b.id, record.agent);
    } else if (record.kind === "tool-results") for (const { toolId } of record.results) this.asking.delete(toolId);
    const holder = this.holders.get(threadId);
    if (!holder) return;
    const tasks = this.tasksOf(threadId);
    if (record.kind === "reply" && record.agent === holder.agent) {
      for (const b of record.blocks) if (b.type === "tool" && RUNS_COMMANDS.test(b.name)) {
        const command = (b.input as { command?: unknown } | null)?.command;
        holder.running.set(b.id, { since: this.now(), command: typeof command === "string" ? command : b.name, shell: SHELL.test(b.name), background: false });
      }
    } else if (record.kind === "tool-results") {
      // A Monitor's or another server's call may go on as a task. For a shell command the tasks don't tell:
      // Codex still lists one there when its result says it ended. Claude Code's hook does (see returned).
      for (const { toolId, text } of record.results) {
        const command = holder.running.get(toolId);
        if (command && text) command.output = text; // Redact complete quotes before clipping the dashboard excerpt.
        if (!command || (command.shell ? command.background : [...tasks.values()].some((t) => t.toolUseId === toolId))) continue;
        // One the hook didn't tell of never ran: it was denied, say.
        this.end(holder, toolId, command.shell && holder.hooked ? 0 : command.ms);
      }
    } else if (record.kind === "task" && (record.change === "ended" || (record.change === "updated" && ["completed", "failed", "stopped"].includes(record.status ?? "")))) {
      // Claude Code's update doesn't name the call.
      const toolUseId = record.toolId ?? tasks.get(record.taskId)?.toolUseId;
      this.end(holder, toolUseId);
      if (holder.agent && toolUseId === holder.agent) {
        // The sub-agent has no more use for it. Calls it was waiting for ended with it, except Codex's commands.
        holder.used = true;
        const tasked = new Set([...tasks.values()].map((t) => t.toolUseId));
        for (const [id, { shell, background }] of holder.running) if (shell ? holder.hooked && !background : !tasked.has(id)) holder.running.delete(id);
      }
    }
    this.settle(threadId, holder);
  }

  /** As `record`, for a call whose result is about to be recorded. */
  returned(threadId: string, { id, background, ms }: ReturnedCall): void {
    const holder = this.holders.get(threadId);
    const command = holder?.running.get(id);
    if (!holder || !command) return;
    if (background) command.background = true;
    // Its result says whether another kind of call goes on (see record).
    else if (!command.shell) command.ms = ms;
    else this.end(holder, id, ms);
    this.settle(threadId, holder);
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

  /** Frees the slot if the run it was for has ended, with nothing its agent started since still running. */
  private settle(threadId: string, holder: Holder): void {
    if (!holder.used || holder.running.size) return;
    this.holders.delete(threadId);
    if (this.release(threadId, holder.slotId)) this.notes.get(threadId)!.push({ text: `${NIMIS_NOTE} ${slotFreedNote(holder.slotId)}`, agent: toldFor(holder) });
  }

  /**
   * What to tell the thread's main agent, or its sub-agent with the task id `agentId`, once, if anything.
   * It's for the sub-agent that asked for the slot while that one works, and the main agent otherwise.
   */
  takeNote(threadId: string, agentId?: string): string | undefined {
    const notes = this.notes.get(threadId) ?? [];
    const i = notes.findIndex((note) => (note.agent && [...this.tasksOf(threadId)].find(([, t]) => t.subagent && t.toolUseId === note.agent)?.[0]) === agentId);
    return i < 0 ? undefined : notes.splice(i, 1)[0].text;
  }

  /** The thread's session ended. */
  ended(threadId: string): void {
    this.holders.delete(threadId);
    this.notes.delete(threadId);
  }
}
