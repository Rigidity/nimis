// What the backend needs from a coding agent's session, whichever provider runs it. Each provider
// has a runner (src/main/claude/runner.ts for Claude Code) that drives its sessions and turns what
// they report into AgentEvents; the backend never sees a provider's own messages.

import { dirname } from "node:path";
import type { z } from "zod";
import type { EffortLevel, ForkOrigin, PermissionMode, Thread, ThreadEvent, UsageWindow } from "@shared/types";
import { shortCommit } from "@shared/types";
import type { QuestionMode } from "@shared/dashboard";
import { questionGuidance } from "@shared/questionGuidance";
import type { NimisMcp, NimisToolName } from "./mcp";
import type { SessionChild } from "./sessionProcesses";
import type { ReturnedCall } from "./slotRuns";
import type { Transcript } from "./resume";
import { ASSISTANT_INSTRUCTIONS } from "./assistant";
import type { AccountLogin } from "./accounts";

/**
 * Tools that act on the user's message the current turn answers. Only the
 * main agent, in the turn itself, may call them: never a sub-agent (they share the MCP server), a
 * Codex child thread, or a call that arrives after its turn moved on.
 */
export const TURN_BOUND_TOOLS: readonly string[] = ["ask_user", "manage_thread", "manage_project", "add_project", "create_thread", "notify_user", "complete_worker", "watch_thread", "manage_desktop_work", "propose_assistant_settings", "send_message", "snooze_thread", "unsnooze_thread"] satisfies NimisToolName[];

const numbered = (image: unknown) => !!image && typeof image === "object" && ("source" in image || "number" in image);

// @prompt Images from a helper
/** Added when a helper's call, or a late one, is refused for giving images by number: what to do instead. */
export const helperImages = (name: string) => (name === "ask_user" || name === "share_outcome" ? " Give images by path instead. current_thread with images lists the copies of ones you opened. If that path is refused too, don't use the image and say why." : "");
// @endprompt

// Ordinary sends retain their existing behavior, including from helpers.
export function needsCurrentTurn(name: string, input: unknown): boolean {
  const args = input as Record<string, unknown> | undefined;
  switch (name) {
    // A number counts the current turn's images. A path means the same to anyone.
    case "share_outcome": return numbered(args?.image);
    case "ask_user": return numbered(args?.image) || (Array.isArray(args?.options) && args.options.some(o => numbered(o?.image)));
    case "send_message": return args?.delivery !== undefined || args?.overrideUsageStop === true;
    case "create_thread": return args?.overrideUsageStop === true;
    case "add_project": return args?.repo !== undefined || args?.device !== undefined;
    case "watch_thread": return args?.followPr !== undefined;
    case "notify_user":
    case "complete_worker": return args?.userRequested === true;
    default: return TURN_BOUND_TOOLS.includes(name);
  }
}

/** The thread events a session produces, which the backend stores as they come. */
export type AgentRecord = Extract<ThreadEvent, { kind: "session" | "reply" | "tool-results" | "compacted" | "task" | "turn-end" }>;

/** A report of plan usage, as a session's plan-usage event carries it. */
export type PlanUsageReport = Omit<Extract<AgentEvent, { type: "plan-usage" }>, "type">;

/**
 * Something a session did. `record`s are stored in the thread's timeline (tool results' images still
 * carry their data, which the backend saves to files first); the rest only steer what the backend
 * does and shows while the session runs.
 */
export type AgentEvent =
  /** A deferred interrupt belongs to a later provider turn already on the wire. */
  | { type: "record"; event: AgentRecord; deferInterrupt?: true; providerFailed?: true; unreadInput?: string; lateImages?: true; viewedImage?: string }
  /** The session began a turn of the thread's own (not a sub-agent's): its first output is on its way. */
  | { type: "turn-start" }
  | { type: "turn-settings" }
  /** A text block of the thread's own reply began streaming, or something else (a tool call, thinking) did. */
  | { type: "stream-start"; text: boolean }
  /** One request, with its cumulative counter for replay detection. */
  | { type: "codex-tokens"; turnId: string; cumulative: number; input: number; output: number; cached: number | null; reasoning: number | null }
  /** More of the text block streaming in. */
  | { type: "stream-text"; text: string }
  /**
   * The plan's usage limits, as the session reported them. With `complete`, these are all of them and
   * replace what was known; otherwise replace matching window ids (whole limits for Codex).
   */
  | { type: "plan-usage"; windows: UsageWindow[]; complete: boolean; codex?: { readAt?: number } }
  /** The session started or stopped compacting its conversation. */
  | { type: "compacting"; active: boolean }
  /** What the user might say next, which Claude Code can suggest once a turn is over. */
  | { type: "prompt-suggestion"; text: string };

/** A tool call's approval: allowed (with its input, which answering a question adds to) or denied, with why. */
export type ApprovalDecision = { allow: true; input: Record<string, unknown> } | { allow: false; message: string; userReason?: string; bypassDenied?: true };

/** In bypass, the safety setting also covers sandbox exceptions. */
export type SafetyCheck = "check" | "wide-removal" | "sandbox";
/** Rules allow explicit delegation. */
export type UserOnly = boolean | "rule";

/** A tool's result, shaped as MCP shapes one: text and images, flagged when the call failed. */
export interface AgentToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

/** The call a tool runs for, as the session describes it. */
export interface AgentToolCall {
  /** The tool call's id in the timeline, when the session says it. */
  toolUseId?: string;
  /** Aborts when the session gives up on the call (it was interrupted, or the session stopped). */
  signal?: AbortSignal;
}

/** A tool nimis gives a session, which each provider's runner offers its agent in its own way. */
export interface AgentTool {
  name: string;
  description: string;
  /** Its arguments. A runner validates them against this before calling `run`. */
  shape: z.ZodRawShape;
  /** Reads only; otherwise it may change things (destructive if `destructive`). */
  readOnly?: boolean;
  destructive?: boolean;
  /** Reaches outside nimis (the web, say). */
  openWorld?: boolean;
  run(args: Record<string, unknown>, call?: AgentToolCall): Promise<AgentToolResult>;
}

/** A named set of tools, with instructions for using them: nimis's own, or the browser's. */
export interface ToolServer {
  name: string;
  instructions: string;
  tools: AgentTool[];
  /** Some of its calls run long (minutes); a runner shouldn't move them to the background. */
  keepInForeground?: boolean;
}

export function sessionServers(hooks: RunnerHooks): ToolServer[] {
  return [hooks.nimis.server(), ...(hooks.browser ? [hooks.browser] : [])];
}

export interface RunnerHooks {
  elicit?: (form: import("@shared/elicitation").Form, signal: AbortSignal) => Promise<import("@shared/elicitation").Reply>;
  /**
   * The assistant's quick-lookup helper's model (see lookupAgent), when it gets one: the utility model,
   * when that's a Claude model. Runners that can't run it as a sub-agent ignore it.
   */
  lookupModel?: string;
  /** Asks for a suggested next message after each turn (see Settings.suggestReplies). Codex has none and ignores it. */
  suggestReplies?: boolean;
  /** Added to the session's environment, which its commands inherit (see buildJobsEnv). */
  env?: Record<string, string>;
  /** The added account the session runs on, which it confirms before anything is sent. The provider's existing sign-in without it. */
  account?: AccountLogin;
  /** The folder of added accounts, which a Codex sandbox that hides sign-ins hides too. */
  accountsRoot?: string;
  /** Starts a new session even for a fork without one: the thread moved here from another provider, with a handoff. */
  freshSession?: boolean;
  onEvent(event: AgentEvent): void;
  /** A model-visible tool image. Keep only for selection in this turn. Null means a gap. */
  previewToolImage?(image: { mediaType: string; data: string } | null): void;
  /** Only for an actual live Codex imageView. Undefined when the project hasn't opted in. */
  readViewedImage?(path: string): Promise<import("@shared/types").StoredImage | null> | undefined;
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
     * Set when this is only one of the agent's safety checks (a write to .git or a shell config file,
     * a dangerous rm...), not a question for the user or one of their own ask rules.
     */
    safetyCheck?: SafetyCheck | null,
    /**
     * Set when only the user should answer (see UserOnly): "rule" when the call matched one of their own ask
     * rules or hooks, true for managed or in-person requests.
     * A thread watching this one can deny either, and allow a "rule" one only when the user asked it to.
     */
    userOnly?: UserOnly,
  ): Promise<ApprovalDecision>;
  /**
   * Something to tell the agent now that a tool call has returned or a task has changed, if anything: the main one, or the
   * sub-agent whose task id this is. `returned` is the call, if the runner knows how it went.
   */
  note?(agentId?: string, returned?: ReturnedCall): string | undefined;
  /** The session ended, either because it was stopped or because it failed. */
  onExit(error: Error | null): void;
  /**
   * Records the agent process the session starts (started in a process group of its own), so nimis
   * can stop it and everything it started when it quits, or at its next start after a crash (see
   * sessionProcesses.ts).
   */
  track?(child: SessionChild): void;
  /** nimis's own tools for this thread. */
  nimis: NimisMcp;
  /** Tools that drive the thread's embedded browser (see browserTools.ts), if the host has one. */
  browser?: ToolServer;
  /** Native assignments already displayed in the session being resumed. */
  codexChildren?(sessionId: string): Iterable<ThreadEvent>;
  /** Codex registers dynamic tools only when creating a session. */
  sessionTools?: {
    /** The catalog of the session to resume or, for a new fork, of the one it's forked from. Null if unknown. */
    given: string | null;
    deferRefresh(): boolean;
    started(sessionId: string, fingerprint: string, refresh: boolean): void;
    history(): string | null;
    delivered(sessionId: string): void;
  };
  /**
   * The instructions the thread's session was last given (a fingerprint, or null if unknown), for an
   * agent whose resumed session keeps the ones it started with (Codex), and a place to record new ones.
   */
  sessionInstructions?: { given: string | null; record(fingerprint: string): void };
}

/** A message as a session is sent it: its text (with any attached files' paths listed), and its images. */
export interface AgentInput {
  /** An automatic notice for the current turn only. On refusal the backend
   * will recheck eligibility instead of the runner starting a fresh turn. */
  onSteerRefused?: () => void;
  /** Positions of plain names in a message that also has the user's own words. */
  plainNames?: number[];
  /** Ephemeral dispatch provenance. Never reconstructed from message text. */
  origin?: string;
  /** When it was sent (see sentNote), so the agent can tell when it was asked. */
  sent?: string;
  /** Advisory settings context, separate from commands and the user's message. */
  preferences?: string;
  text: string;
  images: { mediaType: string; data: string }[];
  /** The message is /compact, to run as a command (see isCompactCommand). */
  compact?: true;
  /** The user wrote `text`, so its @-mentions and command are theirs. Without this it's sent as plain text. */
  fromUser?: true;
}

export interface InterruptOptions {
  keepUnread?: boolean;
}

/** One live agent session for a thread. Each provider has its own; the sandbox can swap in a fake. */
export interface AgentRunner {
  /** Starting message for previews when the provider can reorder turns. Null for its own turns. */
  readonly previewInput?: string | null;
  readonly activeSettings?: Thread["activeSettings"];
  composerCommands?(timeoutMs?: number): Promise<import("../shared/types").ProviderCommand[]>;
  /** False keeps agent corrections in the backend queue, where Stop can pause them. */
  readonly canSteer?: boolean;
  /**
   * Sends a user message; `uuid` comes back in the `answers` of the turn-end that answered it.
   * Priority "next" asks the session to fold it into the running turn after the current step
   * (steering).
   */
  send(input: AgentInput, uuid: string, priority?: "next"): void;
  /**
   * Stops the running turn. A message steered into it that the agent hasn't read yet is dropped with
   * it, and answered by the turn's end; with `keepUnread` (another message is to go first, but this
   * isn't a Stop) it gets a turn of its own instead.
   */
  interrupt(options?: InterruptOptions): Promise<void>;
  /** The mode accepted by the runner, or null for an unconfirmed response. */
  setPermissionMode(mode: PermissionMode): Promise<string | null>;
  setEffort(effort: EffortLevel): Promise<void>;
  /** Uses this model from the session's next request. */
  setModel(model: string): Promise<void>;
  /** Stops one task (a sub-agent, say) without ending the turn. */
  stopTask(taskId: string, recheck?: () => void): Promise<void>;
  /**
   * The start of a file as base64, up to `maxBytes`, read only if the session's agent could read it itself
   * right now: by its rules, sandbox and mode. Null if it couldn't, or if that can't be told.
   */
  readFile(path: string, maxBytes: number): Promise<string | null>;
  /** Offers the agent RunnerHooks.note now, for a session that can add to a turn while a tool runs. Others wait for its result. */
  checkNotes?(): void;
  /** Moves the foreground task the tool call started to the background; false if there was none. */
  backgroundTask(toolUseId: string): Promise<boolean>;
  /**
   * Whether the provider says nothing is left in the idle session that ending it would lose, such as a
   * command it runs in the background or a time it's set to wake at. Not true when that can't be told.
   */
  readonly canClose?: boolean;
  /** Ends the session. Resolves once it has exited, so nothing it ran is still writing. */
  stop(): Promise<void>;
}

export type RunnerFactory = (thread: SessionThread, hooks: RunnerHooks) => AgentRunner;

/**
 * A runner whose session starts only once `ready` settles (when an earlier nimis's session for the
 * thread may still be running, until it's stopped), and takes calls meanwhile, passing them on in
 * order. Stopped before then, it never starts, and reports its exit to `onExit` as a session would;
 * so does a session that couldn't be made, with why.
 */
export function deferredRunner(ready: Promise<unknown>, make: () => AgentRunner, onExit: RunnerHooks["onExit"]): AgentRunner {
  let stopped = false;
  let active: AgentRunner | null = null;
  const real: Promise<AgentRunner | null> = ready.catch(() => {}).then(() => (stopped ? null : make()));
  real.then(
    (runner) => { active = runner; if (!runner) onExit(null); },
    (err) => onExit(err instanceof Error ? err : new Error(String(err))),
  );
  const later = (call: (runner: AgentRunner) => Promise<void> | void) => real.then((runner) => (runner ? call(runner) : undefined));
  return {
    composerCommands: async timeoutMs => active?.composerCommands?.(timeoutMs) ?? [],
    get activeSettings() { return active?.activeSettings; },
    get previewInput() { return active ? active.previewInput : null; },
    get canClose() { return active?.canClose; },
    get canSteer() { return !!active && !stopped && active.canSteer !== false; },
    send: (input, uuid, priority) => {
      if (active && input.onSteerRefused) return active.send(input, uuid, priority);
      void later((r) => r.send(input, uuid, priority)).catch(() => {});
    },
    interrupt: (options) => later((r) => r.interrupt(options)),
    setPermissionMode: (mode) => real.then(r => r ? r.setPermissionMode(mode) : null),
    setEffort: (effort) => later((r) => r.setEffort(effort)),
    setModel: (model) => later((r) => r.setModel(model)),
    checkNotes: () => active?.checkNotes?.(),
    readFile: (path, maxBytes) => real.then((r) => r?.readFile(path, maxBytes) ?? null),
    stopTask: (taskId, recheck) => later((r) => r.stopTask(taskId, recheck)),
    backgroundTask: (toolUseId) => real.then((r) => r?.backgroundTask(toolUseId) ?? false),
    stop() {
      stopped = true;
      return real.then((r) => r?.stop(), () => {});
    },
  };
}

/** Reads what a session's transcript shows it received; nothing if the transcript can't be found. `home` is its account's folder, if that was added. */
export type TranscriptReader = (thread: Pick<Thread, "provider" | "sessionId" | "cwd">, home?: string) => Promise<Transcript>;

/** A thread as its session is started, with what only nimis's settings say about it. */
export type SessionThread = Thread & { assistantInstructions?: string; questionStep?: QuestionMode };

/** What every session should know about where its replies are read. Keep it to what the chat renders (see MessageResponse in the renderer). */
export const INTERFACE_NOTES = `## The Nimis interface

The user reads your replies in the Nimis app, on a computer or a paired phone, not in a terminal.
- Replies render as GitHub-flavored Markdown, including tables, task lists, callouts such as [!NOTE], Mermaid diagrams (\`mermaid\` code blocks) and fenced code, which is highlighted when you name its language. Math isn't rendered.
- Mermaid diagrams take the app's light or dark theme, so don't set one. Links, images, icon packs and math inside them don't work. One with a syntax error shows as its source.
- To show the user an image, embed it with \`![alt](path)\`, using an absolute local path or an https URL. Opening it with a tool doesn't put it in your reply. Local images can be PNG, JPEG, GIF or WebP, up to 8 MB. Keep the file, since it's read each time the reply is shown.
- To link a local text or source file, use its absolute \`file:///\` URL without a line number, which goes in the text instead. Relative links are blocked. Full GitHub issue and PR URLs show as compact links.
- In local image paths and file links, write a space as %20, # as %23 and ? as %3F.
- Tool calls and their output are usually collapsed, so put what the user needs to see in your reply.`;

/** Every session's way to add to the user's dashboard. The tools say the rest. */
export const DASHBOARD_NOTES = `The user's dashboard is the Nimis page listing their threads and the PRs agents marked ready. Only add items the user can act on from the dashboard. Use share_outcome with concrete next steps, and keep results without one in chat. For playtests, demos and samples include experience, a safe image when available and seconds only when known. Group related options under the same name, marking the combined session. Choices send messages, so say exactly what you should do. If you come across other work worth their time, use suggest_work.
For your own and delegated PRs, Ready and Ship both require clean independent review covering the current changes and passing CI on the live head. Once review is clean, call mark_ready with reviewedHead without waiting for CI. Nimis lists the PR once that commit's checks pass. Until then, report it as reviewed with CI running. Before Ship, verify that CI passed or the repository has no CI configured. Missing or pending results don't count as passing.
Confirm every required review focus is covered and no blockers or major findings remain. Reuse valid review evidence for unchanged work. Every substantive change, including a fix after the final pass, needs fresh independent review and retesting. Self-review can't clear this requirement.
Publish requested PRs even if review stops without a clean result. In that case, including no progress or a round limit, call mark_ready with a clear notReady reason and report the gap without restarting the loop. Use notReady as soon as work resumes or readiness lapses. Before reporting a PR ready, make sure it is listed. For linked work, verify the entry with list_dashboard (scope all) or have the worker mark it. Never add a duplicate link.
Ship only with the user's authorization. It covers the named PRs or tasks through in-scope rebases, conflict resolution, fixes, retesting, review and merge. A new commit alone needs no fresh approval. Ask before taking on new scope, another PR or a version outside a limit they set. Stop if they cancel. Separately, at merge time verify that required approvals are in, GitHub reports the PR MERGEABLE and CLEAN, and the live head is the exact revision tested, with independent review covering its current changes.
For a GitHub stack, the normal path is one atomic request through the highest authorized PR. Verify the live repository, stack membership, order and destination on GitHub via the Stacks API. Require exactly the authorized contiguous PRs from the lowest unmerged one. Ask before including any missing dependency. Never include later additions or infer a GitHub stack from branch names.
Immediately before submitting a stack, recheck scope, limits, cancellation and every member's base, exact tested head, independent review, passing configured CI, required approvals, unresolved threads, conflicts and MERGEABLE and CLEAN status. Stop on any blocker or change and revalidate the whole group before proceeding. If the exact scope is uncertain, don't submit. Never bypass protections.
Submit with gh api -X PUT repos/OWNER/REPO/pulls/PR/merge-async -f sha=TESTED_HEAD, naming the verified repository, the highest authorized PR and its tested head. It takes every open PR below that one and none above. Set the route yourself, never the default: -f merge_action=merge_queue if the destination branch has a merge queue, otherwise -f merge_action=direct_merge with the allowed -f merge_method the repository usually uses. Don't use gh stack merge unless its help shows it can require an expected head SHA. Through 0.3.0 it can't, reads a bare number as a stack number first and can merge the whole stack.
The sha pins only that PR. GitHub can't lock the lower heads or the stack's membership, so your recheck covers those. Use stronger locks if it offers them, but missing ones are no reason to merge separately or hold the stack back. Merge separately only if an atomic stack merge is genuinely unavailable before submission, as for ordinary dependency chains outside GitHub stacks or a repository without the merge-async API, and separate merges are allowed. A 404 from that PUT submitted nothing, but means unavailable only once you've confirmed the repository, PR and your access. Then explain why and merge one verified bottom PR at a time with the same safeguards. Confirm each merge and recheck the new base and remaining PRs before continuing. If unsafe, stop and report.
Never split a failed or uncertain request. Only after a direct merge is confirmed failed with nothing landed, fix what's in scope, revalidate the whole group and submit it together again. If a failed request landed any PR or a queue removed one, stop and report. If the outcome is uncertain or a request is already pending, don't submit another. Follow it if its expected head and options match yours. Otherwise check each PR's state, stop and report.
Queued PRs can land separately. If the user requires all or nothing, don't submit to a queue or force a direct merge around one. Stop and ask. Track pending requests by UUID and follow merge queues without resubmitting. Verify each PR actually merged at its expected revision into the intended destination before claiming success. Report partial results or failures and use watch_thread with checks for CI on the combined result.
At handoff and on later completion updates, use full get_thread to compare your worker's final report with the assignment, history and remaining commitments. Use read_message for truncated replies. Idle alone proves nothing.
If fully resolved, use its completionToken with complete_worker before your final report. A one-off review can finish while the PR stays open. Leave uncertain or held work active. Without a token, don't substitute settle_thread unless the user asked.
Don't end your turn with assigned work left and nobody on it. Finish it, or ask for what you need. Stop early only to wait for something that will wake you, such as an answer, a background task or a thread you watch, and say what you're waiting for.
Queued messages, such as the user asking to ship, wait until your turn ends. So don't hold it open for CI, with gh pr checks --watch or by checking again and again. Use watch_thread with checks and end your turn.`;

export const DESKTOP_GUIDANCE = `Default new work to this computer. If the user chose a computer or authorized automatic selection for this task or as a standing rule, follow that instruction without asking again. Otherwise, ask and wait for approval before using another computer for new work, including create_thread with device or manage_desktop_work start. Routing suggestions, unrelated past use, capacity and convenience grant no permission.`;

/** Not for an assistant, whose replies aren't on the dashboard. */
export const REPORT_NOTES = "Finished work is read on the dashboard from your last message. Unless they asked for detail, keep it short: what came of it, and what they need to know or do.";
/** Applies even with blank or custom instructions. Ordinary workers already own their assignments. */
export const ASSISTANT_ROUTING = `## Work in visible Nimis threads
Unless the user explicitly asks you to do the work here, delegate these tasks to a visible Nimis thread from the start:
- Substantial creative work or asset production, including standalone soundtrack samples. Hand off before making even a first sample, whether or not a repository edit is planned.
- Every user-requested code or PR review, even a quick read-only review. A review request alone authorizes findings only. Keep it read-only without edits, posting or merging.
Handle simple lookups and status checks here. Reuse a compatible worker with send_message or start one with create_thread in the right project (@no-project for general tasks). Pass along the user's limits.
Native subagents cannot replace the visible thread. Have the worker run any independent review within its own session.

## Implementation
For implementation work, including dashboard suggestions, carry changes through testing, independent review and a ready-for-review PR unless I explicitly request local-only work. Wait for explicit shipping instructions before merging.
Write that scope into implementation prompts for suggest_work, create_thread, send_message and other handoffs. Preserve narrower requests, including local-only work. Keep read-only, planning and review requests within their stated scope. Respect Plan mode and all permission checks.`;

/** How an assistant uses the dashboard. Its replies aren't listed there, since they're conversation. */
export const ASSISTANT_DASHBOARD = `## When to update the user
Always answer direct requests, even if nothing changed or automated news joins the turn. Honor requested status reports, notifications and wake-ups when their conditions are met.
On automated updates, start with the work. Skip preambles and progress narration. Verify live state and follow through promptly on assigned work, including failures, reviews, questions, handoffs and authorized Ship requests. Keep watches and the dashboard current.
For routine coordination, end without a visible reply. Skip acknowledgments, unchanged CI, repeated waits and dashboard recaps. Worker completion and CI can describe the same Ready result for one PR and commit. Don't announce it twice.
Report new material findings, unresolved blockers, decisions and meaningful outcomes promptly. Combine related results into one update, including a stack's PRs. Always give a final report after complete_worker so Nimis can settle the assignment.
The dashboard already lists stopped threads, PRs marked ready, work in progress and merges. Your replies aren't listed there. When a result needs action, use share_outcome with the next steps they can choose and sum it up here.
If the user answers a worker's dashboard question in this chat, close it with close_item, quoting whole sentences of theirs. If they'd already answered before the worker asked, send the worker their words instead. Never make up an answer for them.`;

/**
 * What nimis tells a session on top of its agent's own instructions: how to ask the user things (see
 * questionGuidance), what its replies can show, how to add to their dashboard, how the assistant works (see ASSISTANT_INSTRUCTIONS), and where a fork works now
 * (see forkPrompt).
 */
export function sessionPrompt(thread: Pick<SessionThread, "cwd" | "branch" | "forkedFrom" | "assistant" | "assistantInstructions" | "questionStep">): string {
  const parts = [questionGuidance(thread.questionStep ?? "ask", thread.assistant), INTERFACE_NOTES, DASHBOARD_NOTES, DESKTOP_GUIDANCE, ...(thread.assistant ? [thread.assistantInstructions ?? ASSISTANT_INSTRUCTIONS, ASSISTANT_ROUTING, ASSISTANT_DASHBOARD] : [REPORT_NOTES]), ...(thread.forkedFrom ? [forkPrompt(thread, thread.forkedFrom)] : [])];
  return parts.filter(Boolean).join("\n\n");
}

export function forkPrompt(thread: Pick<Thread, "cwd" | "branch">, origin: ForkOrigin): string {
  const others = origin.cwds.filter((cwd) => cwd !== thread.cwd);
  const folders = others.length === 1 ? `the folder ${others[0]}` : `the folders ${others.join(", ")}`;
  return [
    `Before this fork, work happened in ${folders}, which belong${others.length === 1 ? "s" : ""} to other threads.`,
    `Read, run and edit files in your worktree ${thread.cwd}${thread.branch ? ` on branch ${thread.branch}` : ""}, which started from commit ${shortCommit(origin.commit)}.`,
    `It includes only what was committed at ${shortCommit(origin.commit)}. Check local files and status.`,
    // Every file's folder is in the same one (see ImageFiles.shareFiles).
    ...(origin.files?.length ? [`If a file attached before this fork is gone, find it under the same folder and file name in ${dirname(dirname(origin.files[0]!))}.`] : []),
  ].join(" ");
}
