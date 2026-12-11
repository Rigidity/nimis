import {
  createSdkMcpServer,
  getSessionMessages,
  type PermissionResult,
  query,
  type Query,
  type SdkMcpToolDefinition,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { BROWSER_SERVER, shortCommit, type EffortLevel, type ForkOrigin, type PermissionMode, type Thread } from "@shared/types";
import type { MessageContent } from "./attachments";
import { BROWSER_INSTRUCTIONS } from "./browserTools";
import type { Transcript } from "./resume";
import { NIMIS_SERVER, type NimisMcp } from "./mcp";

/** A push-based async iterable used as the streaming prompt for a Claude Code session. */
class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(item: SDKUserMessage): void {
    if (this.closed) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    this.closed = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

export interface RunnerHooks {
  onMessage(message: SDKMessage): void;
  /** Asks the user to approve a tool call; resolves with their decision. */
  requestApproval(
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
    reason: string | undefined,
    signal: AbortSignal,
    /** Set when a sub-agent made the call: its task id. */
    agentId?: string,
    /**
     * Set when this is only one of Claude Code's safety checks (a write to .git, .claude or a shell
     * config file, a dangerous rm...), not a question for the user or one of their own ask rules.
     */
    safetyCheck?: SafetyCheck | null,
  ): Promise<PermissionResult>;
  /** The session ended, either because it was stopped or because it failed. */
  onExit(error: Error | null): void;
  /** nimis's own tools for this thread, served to the session as the "nimis" MCP server. */
  nimis: NimisMcp;
  /** Tools that drive the thread's embedded browser (see browserTools.ts), if the host has one. */
  browserTools?: SdkMcpToolDefinition<any>[];
}

/** One live agent session for a thread. ThreadRunner is the real one; the sandbox can swap in a fake. */
export interface AgentRunner {
  /**
   * Queues a user message; `uuid` comes back in the `user_message_uuids` of the result that consumed it.
   * Priority "next" asks Claude Code to fold it into the running turn after the current step (steering),
   * as it does for a message typed mid-turn. `content` is the text, or content blocks when the
   * message has images or files attached (see messageContent).
   */
  send(content: MessageContent, uuid: string, priority?: "next"): void;
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  setEffort(effort: EffortLevel): Promise<void>;
  /** Uses this model from the session's next request. */
  setModel(model: string): Promise<void>;
  /** Stops one task (a sub-agent, say) without ending the turn. */
  stopTask(taskId: string): Promise<void>;
  /** Moves the foreground task the tool call started to the background; false if there was none. */
  backgroundTask(toolUseId: string): Promise<boolean>;
  /** Ends the session. Resolves once it has exited, so nothing it ran is still writing. */
  stop(): Promise<void>;
}

export type RunnerFactory = (thread: Thread, hooks: RunnerHooks) => AgentRunner;

/** Reads what a session's transcript shows it received; nothing if the transcript can't be found. */
export type TranscriptReader = (sessionId: string, cwd: string) => Promise<Transcript>;

/**
 * The transcript keeps the uuid nimis sent with each user message. It's read as a chain from the
 * latest message back, which stops at a compaction: the summary that starts the chain stands in for
 * everything before it.
 */
export const readTranscript: TranscriptReader = async (sessionId, cwd) => {
  const received = new Set<string>();
  let compactedAt: number | null = null;
  for (const m of await getSessionMessages(sessionId, { dir: cwd })) {
    if (m.type !== "user") continue;
    const row = m as { isCompactSummary?: boolean; timestamp?: string };
    // The chain starts at the latest compaction's summary. Without a time, count it as recent.
    if (row.isCompactSummary) compactedAt = row.timestamp ? Date.parse(row.timestamp) : Date.now();
    else received.add(m.uuid);
  }
  return { received, compactedAt };
};

/**
 * The fields the SDK passes to canUseTool at run time but leaves out of its CanUseTool type (sdk.mjs
 * copies them from the control request; sdk.d.ts documents them there as decision_reason_type,
 * decision_reason_code, requires_user_interaction and ask_rule_source).
 */
interface AskDetails {
  decisionReason?: string;
  decisionReasonType?: string;
  decisionReasonCode?: string;
  requiresUserInteraction?: boolean;
  matchedAskRule?: unknown;
  askRuleSource?: string;
}

/**
 * One of Claude Code's safety checks, which the bypassAsks setting may answer: "wide-removal" is a
 * command that removes (or could remove) the filesystem root, the home folder or another top-level
 * path, which nimis never approves without the user.
 */
export type SafetyCheck = "check" | "wide-removal";

/**
 * Whether Claude Code asks only because of one of its safety checks, and which kind. A compound Bash
 * command reports "subcommandResults", whose reason is the nested safety check's warning; without one,
 * a subcommand hit something else (an ask rule), so it doesn't count. An ask with a matched ask rule,
 * one the user has to answer on the card, one with any other reason code (such as the user's own
 * permissions.blockReadsOutsideWorkingDirectories), or one from an older CLI that doesn't give the
 * type never counts.
 */
export function safetyCheckOf(options: AskDetails): SafetyCheck | null {
  if (options.requiresUserInteraction || options.matchedAskRule !== undefined || options.askRuleSource !== undefined) return null;
  const isCheck =
    options.decisionReasonType === "safetyCheck" || (options.decisionReasonType === "subcommandResults" && !!options.decisionReason?.trim());
  if (!isCheck) return null;
  if (options.decisionReasonCode === undefined) return "check";
  return options.decisionReasonCode === "wide_removal" ? "wide-removal" : null;
}

/**
 * Tells a fork's session that the conversation so far happened in another thread's folder, so it
 * works in its own worktree rather than following the earlier messages' paths into the original's.
 */
export function forkPrompt(thread: Pick<Thread, "cwd" | "branch">, origin: ForkOrigin): string {
  const others = origin.cwds.filter((cwd) => cwd !== thread.cwd);
  const folders = others.length === 1 ? `the folder ${others[0]}` : `the folders ${others.join(", ")}`;
  return [
    `This conversation was forked from another thread. The earlier messages happened in ${folders}, which belong${others.length === 1 ? "s" : ""} to other threads.`,
    `From the fork on, you work in a separate worktree of your own, ${thread.cwd}${thread.branch ? ` on branch ${thread.branch}` : ""}, which started from commit ${shortCommit(origin.commit)}.`,
    `Don't read, run anything in, or change ${others.length === 1 ? "that folder" : "those folders"}: use the same paths under ${thread.cwd} instead.`,
    `Your worktree holds only what was committed at ${shortCommit(origin.commit)}, so changes the earlier messages made without committing them aren't there: check git status and the files before relying on them.`,
  ].join(" ");
}

/**
 * Owns one live Claude Code session for a thread. The session stays open between turns,
 * so follow-up messages go to the same process; after an app restart the thread resumes
 * from its stored session id.
 */
export class ThreadRunner implements AgentRunner {
  private queue = new MessageQueue();
  private q: Query;
  private stopped = false;
  private exited: Promise<void>;

  constructor(thread: Thread, hooks: RunnerHooks) {
    // A fork's first session continues its parent's, cut off after the reply it was forked from, as a
    // session of its own (whose transcript is kept under the fork's folder); later ones resume that.
    const fork = !thread.sessionId ? thread.forkedFrom : null;
    const q = query({
      prompt: this.queue,
      options: {
        cwd: thread.cwd,
        resume: thread.sessionId ?? fork?.sessionId ?? undefined,
        ...(fork && { forkSession: true, resumeSessionAt: fork.messageUuid }),
        model: thread.model ?? undefined,
        permissionMode: thread.permissionMode,
        effort: thread.effort,
        // Lets the user switch a live session into bypass mode later; it does not enable it.
        allowDangerouslySkipPermissions: true,
        // A fork's conversation is full of its parent's paths; every session of it is told where it works now.
        systemPrompt: { type: "preset", preset: "claude_code", ...(thread.forkedFrom && { append: forkPrompt(thread, thread.forkedFrom) }) },
        tools: { type: "preset", preset: "claude_code" },
        // Stream text as it is written; the backend relays it without storing it.
        includePartialMessages: true,
        // nimis's tools, and the browser's when the host has one; calls to them go through canUseTool like any other tool's.
        mcpServers: {
          [NIMIS_SERVER]: hooks.nimis.server(),
          ...(hooks.browserTools && {
            [BROWSER_SERVER]: createSdkMcpServer({ name: BROWSER_SERVER, version: "1.0.0", instructions: BROWSER_INSTRUCTIONS, tools: hooks.browserTools }),
          }),
        },
        // Sub-agents' text and thinking too, not only their tool calls, so their whole chat can be shown.
        forwardSubagentText: true,
        canUseTool: (toolName, input, options) => {
          const { signal, decisionReason, toolUseID, agentID } = options;
          return hooks.requestApproval(toolName, input, toolUseID, decisionReason, signal, agentID, safetyCheckOf(options));
        },
      },
    });
    this.q = q;

    this.exited = (async () => {
      try {
        for await (const message of q) hooks.onMessage(message);
        hooks.onExit(null);
      } catch (err) {
        hooks.onExit(this.stopped ? null : err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }

  send(content: MessageContent, uuid: string, priority?: "next"): void {
    this.queue.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      uuid: uuid as SDKUserMessage["uuid"],
      ...(priority ? { priority } : {}),
    });
  }

  async interrupt(): Promise<void> {
    await this.q.interrupt();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.q.setPermissionMode(mode);
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    // The flag settings layer is the session's own, so this doesn't change the user's Claude Code settings.
    await this.q.applyFlagSettings({ effortLevel: effort });
  }

  async setModel(model: string): Promise<void> {
    await this.q.setModel(model);
  }

  async stopTask(taskId: string): Promise<void> {
    await this.q.stopTask(taskId);
  }

  backgroundTask(toolUseId: string): Promise<boolean> {
    return this.q.backgroundTasks(toolUseId);
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.queue.close();
    this.q.close();
    return this.exited;
  }
}
