// The runs slots are for: a slot covers one heavy command, and is freed when that command ends.
//
// Nimis sees when a command starts and ends, for both providers and their sub-agents, but not how heavy it
// is. So the run is any command the slot's agent starts once it has it that lasts SLOT_RUN_MS: shorter ones,
// such as git status, don't use it up. A command that goes on in the background ends when its task does.
//
// What it can't see keeps the slot until it's released or the turn ends: a command detached with & or
// nohup, and one a sub-agent runs on its parent's slot.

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
const REQUEST_SLOT = "mcp__nimis__request_slot";

/** What it needs of the backend's tasks: those running, by id. */
type Tasks = ReadonlyMap<string, { subagent: boolean; toolUseId?: string; backgrounded: boolean }>;

interface Holder {
  /** The sub-agent that asked for the slot (its own call's id), or undefined for the main agent. */
  agent: string | undefined;
  /** The commands it started since that still run, by call, and when each did. */
  running: Map<string, number>;
  /** Whether one of them lasted long enough to be what the slot was for. */
  used: boolean;
}

export class SlotRuns {
  private holders = new Map<string, Holder>();
  /** The sub-agents whose request_slot calls are open, by call. */
  private asking = new Map<string, string>();
  /** What to tell each thread's agent, or the sub-agent that asked for the slot. */
  private notes = new Map<string, { text: string; agent?: string }>();

  constructor(private readonly now: () => number) {}

  /** The thread got a slot, which the tool call `toolUseId` asked for. */
  granted(threadId: string, toolUseId?: string): void {
    this.holders.set(threadId, { agent: toolUseId === undefined ? undefined : this.asking.get(toolUseId), running: new Map(), used: false });
    this.notes.delete(threadId);
  }

  /**
   * Follows the thread's commands. `tasks` are those running. Returns whether the run its slot was for has
   * now ended, with nothing its agent started since still running.
   */
  record(threadId: string, record: AgentRecord, tasks: Tasks): boolean {
    if (record.kind === "reply" && record.agent) {
      for (const b of record.blocks) if (b.type === "tool" && b.name === REQUEST_SLOT) this.asking.set(b.id, record.agent);
    } else if (record.kind === "tool-results") for (const { toolId } of record.results) this.asking.delete(toolId);
    const holder = this.holders.get(threadId);
    if (!holder) return false;
    if (record.kind === "reply" && record.agent === holder.agent) {
      for (const b of record.blocks) if (b.type === "tool" && RUNS_COMMANDS.test(b.name)) holder.running.set(b.id, this.now());
    } else if (record.kind === "tool-results") {
      const background = new Set([...tasks.values()].flatMap((t) => (t.backgrounded && t.toolUseId ? [t.toolUseId] : [])));
      for (const { toolId } of record.results) if (!background.has(toolId)) this.end(holder, toolId);
    } else if (record.kind === "task" && record.change === "ended" && record.toolId) this.end(holder, record.toolId);
    return holder.used && !holder.running.size;
  }

  /** As `record`, for a command that ended, learned before its result is recorded. */
  commandEnded(threadId: string, toolUseId: string): boolean {
    const holder = this.holders.get(threadId);
    if (!holder) return false;
    this.end(holder, toolUseId);
    return holder.used && !holder.running.size;
  }

  /** The command starts only now, having waited for approval. */
  approved(threadId: string, toolUseId: string): void {
    const running = this.holders.get(threadId)?.running;
    if (running?.has(toolUseId)) running.set(toolUseId, this.now());
  }

  private end(holder: Holder, toolUseId: string): void {
    const since = holder.running.get(toolUseId);
    if (since === undefined) return;
    holder.running.delete(toolUseId);
    if (this.now() - since >= SLOT_RUN_MS) holder.used = true;
  }

  /** The thread's slot was freed as its run ended, which its agent is to be told. */
  freed(threadId: string, slotId: string): void {
    const agent = this.holders.get(threadId)?.agent;
    this.holders.delete(threadId);
    // Codex can't be told anything for a sub-agent, so its main agent is.
    this.notes.set(threadId, { text: `${NIMIS_NOTE} ${slotFreedNote(slotId)}`, agent: agent?.startsWith("codex-agent:") ? undefined : agent });
  }

  /**
   * What to tell the thread's main agent, or its sub-agent with the task id `agentId`, if anything. It's
   * for the sub-agent that asked for the slot while that one works, and the main agent otherwise.
   */
  note(threadId: string, tasks: Tasks, agentId?: string): string | undefined {
    const note = this.notes.get(threadId);
    if (!note) return undefined;
    const asked = note.agent && [...tasks].find(([, t]) => t.subagent && t.toolUseId === note.agent)?.[0];
    return (asked || undefined) === agentId ? note.text : undefined;
  }

  /** The agent was told `text`. */
  told(threadId: string, text: string): void {
    if (this.notes.get(threadId)?.text === text) this.notes.delete(threadId);
  }

  /** The thread's session ended. */
  ended(threadId: string): void {
    this.holders.delete(threadId);
    this.notes.delete(threadId);
  }
}
