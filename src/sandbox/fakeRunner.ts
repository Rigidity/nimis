import { headCommit } from "../main/git";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BROWSER_TOOL_PREFIX, type EffortLevel, type ForkOrigin, type PermissionMode, type PrStatus, type Thread } from "@shared/types";
import { PATCH_TOOL } from "@shared/tools";
import { CodexEvents } from "../main/codex/events";
import { liveClaudeEvents } from "../main/claude/events";
import { isNimisNote } from "@shared/watchNote";
import { BRIEFING_CONTEXT_START } from "../main/briefing";
import { RESUME_NUDGE, type Transcript } from "../main/resume";
import { HANDOFF_INCOMING } from "../main/rotation";
import type { AgentInput, AgentRunner, InterruptOptions, RunnerHooks, SafetyCheck } from "../main/runner";
import type { NimisToolName } from "../main/mcp";
import type { FakeGitHub, FakeItem } from "./fakeGitHub";

export interface FakeRunnerOptions {
  /** Multiplies every delay; tests use a small value to run quickly. Default 1. */
  timeScale?: number;
  /**
   * Whether the fake is logged in to a claude.ai plan, which reports usage limits. False acts like
   * an API key, which reports none. Default true.
   */
  plan?: boolean;
  /**
   * Whether results report the turn's own cost (`model_usage_since_last_result`), as recent CLIs
   * do. False leaves only the session's running total, as older ones do. Default true.
   */
  turnCost?: boolean;
  /**
   * When set, a "background" command finishes when the promise this returns resolves (or is stopped),
   * not after its usual time: for tests that need it running until they say.
   */
  backgroundRuns?: () => Promise<void>;
  /** Whether a finished background command is reported in a turn of the session's own. Default: always. */
  reportsBackground?: () => boolean;
  /** The fake GitHub the "openpr", "mergepr" and "closepr" triggers work in. Without one, they fail. */
  github?: FakeGitHub;
  /** Where the "browse" trigger points the browser. Default: the sandbox's demo page on its default port. */
  browseUrl?: string;
}

/**
 * A scripted stand-in for a Claude Code session, so the UI can be exercised in a browser
 * without spending tokens. What it does depends on words in each message:
 *
 * - "tools"    calls Bash and Edit in one message (each needs approval in Auto)
 * - "tool"     calls Bash; in Auto this raises an approval request
 * - "patch"    applies a two-file patch the way Codex shows one (ApplyPatch), asking first in Auto
 * - "question" asks two questions with AskUserQuestion (which library, single choice; which checks,
 *              several), which asks the user in every permission mode, as Claude Code's does, then
 *              says what they answered, or that they dismissed them
 * - "safety"   runs two commands that trip Claude Code's safety checks in every mode, as the real CLI's
 *              do in "Bypass": a write to a git hook, then `rm -rf ~/` (a "wide removal").
 *              The "Safety and sandbox checks in bypass mode" setting answers them in "Bypass"
 * - "agent"    runs two sub-agents at once: "Survey the repo" in the foreground, which starts a nested
 *              one, and "Check the test setup" in the background, whose Bash call needs approval in
 *              Auto. The turn ends once the foreground one is done; the background
 *              one reports in a turn of its own when it finishes, as Claude Code does. With "slow",
 *              each of their steps takes five times as long; with "broken", the background one fails.
 * - "background" starts a Bash command in the background (`run_in_background`), as a task of its
 *              own, and ends the turn while it runs. About 6 seconds later (30 with "slow") the
 *              command finishes and the session reports it in a turn of its own, as Claude Code does
 * - "slow"     takes about 8 seconds, so Stop can be tested
 * - "fail"     ends the turn with an error result
 * - "apierror" ends the turn with an API error (subtype "success" with is_error, like a rate limit)
 * - "crash"    ends the whole session with an error, like a CLI that dies
 * - "long"     streams a long markdown reply, to test streaming and scrolling
 * - "localfiles" writes a Markdown file, a JSON file, a .env file and a file in a hidden folder into
 *              the thread's worktree and links to them (and to README.md and a missing file), to try
 *              previewing local text files from a reply, and its refusals
 * - "codeonly" replies with a code block and nothing else, which has no headline by rule
 * - "silent"   finishes the turn without replying
 * - "essay"    streams a reply five times as long, with a code block in each part, to measure how
 *              the window keeps up with a long stream
 * - "link"     reads PR octo/demo#12 (`gh pr view`, which only fills in a link the thread already has),
 *              has a subagent view octo/other#99 (which must not be linked), opens PR octo/demo#13
 *              (`gh pr create`) and reads Jira ticket DEMO-7
 *              on acme.atlassian.net through the Atlassian MCP, each a tool call needing approval
 *              in Auto
 * - "triage"   reads issue octo/demo#15 (`gh issue view`), files two issues (`gh issue create`), edits
 *              one of them (`gh issue edit`), comments on #15 (`gh issue comment`) and makes a branch
 *              for octo/demo#31 (`gh issue develop`), each a Bash call needing approval in Auto. nimis links #31 as implementing, and nothing else
 * - "mcp"      calls nimis's own MCP tools through the same handlers a real session's MCP server
 *              uses: links octo/demo#21 to the thread as "reviewing" (`mcp__nimis__link`), then
 *              lists the threads (`mcp__nimis__list_threads`), each needing approval in Auto
 * - "notify"   sends the user a phone notification with nimis's notify_user (the
 *              sandbox logs it rather than sending it to ntfy), needing approval in Auto
 * - "spawn"    starts two threads through nimis's own MCP tools, as a coordinator would: one in a
 *              new worktree working slowly ("slow"), and one in the project folder that calls Bash
 *              ("tool"), watching both, then sends that one a message (`mcp__nimis__create_thread`,
 *              `mcp__nimis__send_message`), each needing approval in Auto
 * - "recordpr <pr> [rounds] [fixes <pr>]"  reports a PR's review rounds and the PR it fixes
 *              (`mcp__nimis__record_pr_outcome`)
 * - "askuser" or "decidefornow"  puts a question on the dashboard and carries on, or a choice it made
 *              for now (`mcp__nimis__ask_user`). It answers what you ask back there, and closes a choice
 *              you change as done (`mcp__nimis__close_item`)
 * - "markready <pr>" or "notready <pr>"  lists a PR as ready on the dashboard, or says why it isn't
 *              (`mcp__nimis__mark_ready`)
 * - "suggest <title>"  suggests that work in the thread's project (`mcp__nimis__suggest_work`)
 * - "shareresult <title>"  puts a result on the dashboard (`mcp__nimis__share_outcome`)
 * - "openpr"   opens a PR from the thread's branch with `gh pr create`, in the fake GitHub
 * - "mergepr"  merges the thread's open PR with `gh pr merge` (no number: the branch's PR), in the
 *              fake GitHub, then reads it back with `gh pr view <n>`, which shows nimis it's merged;
 *              nimis settles the thread after the turn if all its PRs are done
 * - "closepr"  closes the thread's open PR with `gh pr close`, the same way
 * - "redci", "greenci", "changesreq", "approvepr", "conflictpr", "resolvepr", "stackpr"
 *              play CI, a reviewer or the base branch on the thread's open PR in the fake GitHub (no
 *              tool call): a new push fails checks `test` and `lint`, or passes them all; a reviewer
 *              requests changes with two comments, or approves; the base moves on and conflicts with
 *              it, or a new push resolves that; or it's stacked on the PR opened before it. nimis shows it on the PR's link after its next look
 *              at GitHub, calls the user over to a new conflict, and with Settings.notifyPrActivity
 *              on, tells the thread about failures and comments
 * - "browse"   drives the thread's browser with nimis's real browser tools: navigate to the demo
 *              page, snapshot it, click its About link and take a screenshot (each needs approval
 *              in Auto)
 * - "quiet"    moves no usage limit by a whole point, so no usage report is sent (on a plan, every
 *              other completed turn moves the 5-hour limit 4 points and the weekly one 1 point)
 * - "burn"     moves the weekly limit 30 points instead of 1, to reach the usage at which nimis stops
 *              all work (Settings.usageStopPercent)
 * - nimis's resume note (after a restart) calls Bash again, like "tool"
 * - news from nimis that a thread it watches waits for approvals allows each (`mcp__nimis__answer_approval`)
 * - anything else gets a short echo reply
 *
 * Like the real SDK, each result lists the uuids of the messages it answered, and messages queued
 * while a turn runs are answered together by the next turn, except ones sent with priority "next"
 * (steering), which the running turn takes in before it finishes and answers too. Auto simulates provider approval requests.
 */
export class FakeRunner implements AgentRunner {
  /** Its background work is all reported as tasks. */
  readonly canClose = true;
  conflictReply = "I need your decision on the conflicting edits.";
  followUpReply = "PR_FOLLOWING";
  private sessionId: string;
  private mode: PermissionMode;
  /** The level the fake was told to use; it doesn't change what the fake does. */
  effort: EffortLevel;
  /** The model the fake was told to use; like effort, it doesn't change what the fake does. */
  model: string | null;
  private queue: { text: string; uuid: string; priority?: "next"; compact?: true }[] = [];
  private busy = false;
  /** The turn in progress, or the last one. */
  private currentTurn = Promise.resolve();
  private cancelTurn: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private totalCost = 0;
  private codex: boolean;
  private codexTurnId = randomUUID();
  /** How big the conversation's context is, in tokens: what the fake's replies report it sent. */
  private contextTokens = FAKE_BASE_CONTEXT;
  /** Turns the session's messages into events, pairing each turn's last request with the context window. */
  private events = liveClaudeEvents();
  private timeScale: number;
  private backgroundRuns?: () => Promise<void>;
  private reportsBackground: () => boolean;
  private plan: boolean;
  private reportsTurnCost: boolean;
  private github: FakeGitHub | undefined;
  private branch: string;
  private browseUrl: string;
  /** Sub-agents and background commands running now, by task id. */
  private tasks = new Map<string, FakeTask>();
  /** Where this session was forked from, for a fork's first session; the echo says so. */
  private forkedFrom: ForkOrigin | null;

  /** The thread's worktree, if it has one: the fake Edit really changes README.md there, so the changes panel has something to show. */
  private worktree: string | null;

  constructor(
    thread: Thread,
    private hooks: RunnerHooks,
    options: FakeRunnerOptions = {},
  ) {
    this.codex = thread.provider === "codex";
    this.sessionId = thread.sessionId ?? randomUUID();
    this.forkedFrom = thread.sessionId || hooks.freshSession ? null : thread.forkedFrom;
    this.worktree = thread.worktreePath;
    this.mode = thread.permissionMode;
    this.effort = thread.effort;
    this.model = thread.model;
    this.timeScale = options.timeScale ?? 1;
    this.backgroundRuns = options.backgroundRuns;
    this.reportsBackground = options.reportsBackground ?? (() => true);
    this.plan = options.plan ?? true;
    this.reportsTurnCost = options.turnCost ?? true;
    this.github = options.github;
    this.branch = thread.branch ?? "main";
    this.browseUrl = options.browseUrl ?? "http://127.0.0.1:4791/browser-demo/";
  }

  /** The advisory context the last message came with (notices, the assistant's memory and preferences). */
  private lastContext?: string;

  send(input: AgentInput, uuid: string, priority?: "next"): void {
    // Attached images read as "[image]", so the echo shows they arrived.
    const text = [...input.images.map(() => "[image]"), input.text].filter(Boolean).join("\n");
    this.lastContext = input.preferences;
    this.queue.push({ text, uuid, priority, compact: input.compact });
    this.emit({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
    void this.drain();
  }

  async interrupt({ keepUnread }: InterruptOptions = {}): Promise<void> {
    // Like Claude Code asked to cancel its queue, which it reports before the stopped turn's result.
    if (!keepUnread) for (const { uuid } of this.queue.splice(0)) this.emit({ type: "command_lifecycle", command_uuid: uuid, state: "cancelled" });
    this.cancelTurn?.();
    // Without perTaskStopAffordance, Claude Code's interrupt stops background agents too.
    for (const task of this.tasks.values()) task.abort.abort();
  }

  async stopTask(taskId: string): Promise<void> {
    this.tasks.get(taskId)?.abort.abort();
  }

  async backgroundTask(toolUseId: string): Promise<boolean> {
    const task = this.taskFor(toolUseId);
    if (!task || task.background) return false;
    task.background = true;
    this.emit({ type: "system", subtype: "task_updated", task_id: task.taskId, patch: { is_backgrounded: true } });
    task.onBackground?.();
    return true;
  }

  async setPermissionMode(mode: PermissionMode): Promise<PermissionMode> {
    this.mode = mode;
    return mode;
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    this.effort = effort;
  }

  async setModel(model: string): Promise<void> {
    this.model = model;
  }

  private exited?: Promise<void>;

  stop(): Promise<void> {
    if (this.exited) return this.exited;
    this.stopped = true;
    this.cancelTurn?.();
    for (const task of this.tasks.values()) task.abort.abort();
    // Like the real SDK, the session finishes exiting a moment after it's asked to stop.
    this.exited = new Promise((resolve) =>
      setTimeout(() => {
        this.hooks.onExit(null);
        resolve();
      }, 0),
    );
    return this.exited;
  }

  private crash(): void {
    this.stopped = true;
    this.hooks.onExit(new Error("The fake agent's session crashed."));
  }

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    // Everything queued by the time a turn starts runs as that one turn, and is written to the
    // transcript as it starts, like Claude Code does.
    while (this.queue.length && !this.stopped) {
      const batch = this.queue.splice(0);
      recordTranscript(this.sessionId, batch.map((m) => m.uuid));
      this.currentTurn = this.turn(batch);
      await this.currentTurn;
    }
    this.busy = false;
  }

  private needsApproval(): boolean {
    return this.mode === "auto";
  }

  /** Sends a message as Claude Code would, through the same adapter the real runner uses. */
  private emit(message: Record<string, unknown>): void {
    if (this.stopped) return;
    for (const event of this.events({ uuid: randomUUID(), session_id: this.sessionId, ...message })) {
      if (this.codex && event.type === "record" && !("agent" in event.event && event.event.agent)) {
        if (event.event.kind === "reply") {
          event.event.phase = "final_answer";
          event.event.codexTurnId = this.codexTurnId;
        } else if (event.event.kind === "turn-end") {
          event.event.codexTurnId = this.codexTurnId;
          this.codexTurnId = randomUUID();
        }
      }
      this.hooks.onEvent(event);
    }
  }

  private assistant(content: Record<string, unknown>[], parentToolUseId: string | null = null, fields: Record<string, unknown> = {}): void {
    // Like a real request, the thread's own reports what it sent: the context so far, nearly all of it
    // cached. The message Claude Code makes up for a failed request sent nothing.
    const usage = parentToolUseId || fields.error ? undefined : { input_tokens: 3, cache_read_input_tokens: this.contextTokens - 400, cache_creation_input_tokens: 397, output_tokens: 120 };
    if (usage) this.contextTokens += 520;
    this.emit({ type: "assistant", parent_tool_use_id: parentToolUseId, message: { role: "assistant", model: FAKE_MODEL, content, ...(usage && { usage }) }, ...fields });
  }

  /** Summarizes the conversation, as Claude Code's compaction does: reports it's compacting, then where it compacted. */
  private async compact(trigger: "auto" | "manual", wait: (ms: number) => Promise<void>): Promise<void> {
    this.emit({ type: "system", subtype: "status", status: "compacting" });
    await wait(2500);
    const pre = this.contextTokens;
    this.contextTokens = FAKE_BASE_CONTEXT + 2_000;
    // Then, as a real session does: init again, the boundary, the summary the conversation carries on
    // from, and for /compact, the command's output.
    this.emit({ type: "system", subtype: "status", status: null, compact_result: "success" });
    this.emit({ type: "system", subtype: "init", model: "fake-agent", cwd: "", tools: [], mcp_servers: [] });
    this.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger, pre_tokens: pre, post_tokens: this.contextTokens, duration_ms: 2500 * this.timeScale } });
    this.emit({
      type: "user",
      parent_tool_use_id: null,
      isSynthetic: true,
      message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n(The fake agent's summary.)" },
    });
    if (trigger === "manual") this.emit({ type: "user", parent_tool_use_id: null, isReplay: true, message: { role: "user", content: "<local-command-stdout>Compacted </local-command-stdout>" } });
  }

  /** Reports plan usage like a claude.ai login does, climbing a little with every turn. */
  private reportUsage(burn: boolean): void {
    const now = Date.now() / 1000;
    const window = (w: FakeWindow, step = w.perTurn) => {
      // A full window starts a new period, like a real one resetting.
      if (w.used + step > 1 || w.resetsAt <= now) Object.assign(w, { used: 0, resetsAt: now + w.periodSeconds });
      w.used += step;
      return { utilization: w.used, resetsAt: w.resetsAt, status: "allowed" };
    };
    this.emit({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: window(fakeUsage.fiveHour), seven_day: window(fakeUsage.weekly, burn ? 0.3 : undefined) } },
    });
  }

  /** Plays CI or a reviewer on the thread's open PR in the fake GitHub; says what changed. */
  private async runCiTrigger(trigger: keyof typeof CI_TRIGGERS): Promise<string> {
    const github = this.github;
    const pr = github?.openPrsFrom(this.branch)[0];
    if (!github || !pr) return `(The fake ${trigger} needs an open PR from ${this.branch}: send "openpr" first.)`;
    const { say, change } = CI_TRIGGERS[trigger];
    github.setStatus(github.repo, pr.number, (s) => change(s, pr.number));
    if (trigger === "conflictpr" && this.worktree) {
      github.setStatus(github.repo, pr.number, {
        head: await headCommit(this.worktree),
        target: { repo: github.repo, branch: this.branch, base: "main", baseHead: "fake-base" },
      });
    }
    return `(In the fake GitHub, ${say} on ${github.repo}#${pr.number}.)`;
  }

  /** What a PR trigger's command does in the fake GitHub, once it's allowed to run. */
  private runPrTrigger(trigger: keyof typeof PR_TRIGGERS): PrOutcome {
    const github = this.github;
    if (!github) return { text: "gh: the fake agent has no fake GitHub to work in.", failed: true };
    if (trigger === "openpr") return { text: `https://github.com/${github.repo}/pull/${github.openPr(this.branch, `Work from ${this.branch}`).number}\n`, failed: false };
    const { state, done } = PR_TRIGGERS[trigger];
    const pr = github.openPrsFrom(this.branch)[0];
    if (!pr) return { text: `no open pull requests found for branch "${this.branch}"`, failed: true };
    github.setState(github.repo, pr.number, state);
    return { text: `✓ ${done} pull request ${github.repo}#${pr.number} (${pr.title})`, failed: false, changed: pr };
  }

  private toolResult(toolUseId: string, content: ToolOutput, isError: boolean, parentToolUseId: string | null = null, output?: Record<string, unknown>): void {
    this.emit({
      type: "user",
      parent_tool_use_id: parentToolUseId,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError, content }] },
      ...(output ? { tool_use_result: output } : {}),
    });
  }

  /**
   * Runs a scripted sub-agent like Claude Code does: task_started, its own messages (with
   * parent_tool_use_id set to the Agent call), task_progress after each tool call, and a
   * task_notification when it ends. Resolves with how it ended; never rejects.
   */
  private taskFor(toolUseId: string): FakeTask | undefined {
    return [...this.tasks.values()].find((t) => t.toolUseId === toolUseId);
  }

  /** Answers an Agent call for an agent that runs in the background, as Claude Code does right away. */
  private launched(spec: AgentScript): void {
    const taskId = this.taskFor(spec.id)?.taskId ?? "";
    this.toolResult(spec.id, `Async agent launched successfully.\nagentId: ${taskId}`, false, null, {
      status: "async_launched",
      isAsync: true,
      agentId: taskId,
      description: spec.description,
      prompt: spec.prompt,
    });
  }

  private async runAgent(spec: AgentScript, scale: number, parent?: FakeTask): Promise<AgentOutcome> {
    const taskId = `a${randomUUID().slice(0, 12).replace("-", "")}`;
    const task: FakeTask = { taskId, toolUseId: spec.id, abort: new AbortController(), background: !!spec.background };
    this.tasks.set(taskId, task);
    // Stopping an agent stops the agents it started.
    parent?.abort.signal.addEventListener("abort", () => task.abort.abort(), { once: true });
    const parentTaskId = parent?.taskId;
    const meta = { agent_id: taskId, subagent_type: spec.type, task_description: spec.description };
    const startedAt = Date.now();
    const usage = { total_tokens: 0, tool_uses: 0, duration_ms: 0 };
    const tick = () => Object.assign(usage, { duration_ms: Date.now() - startedAt });
    const progress = (lastTool: string) =>
      this.emit({ type: "system", subtype: "task_progress", task_id: taskId, tool_use_id: spec.id, description: spec.description, subagent_type: spec.type, usage: tick(), last_tool_name: lastTool });
    this.emit({
      type: "system",
      subtype: "task_started",
      task_id: taskId,
      tool_use_id: spec.id,
      description: spec.description,
      subagent_type: spec.type,
      prompt: spec.prompt,
      task_type: "local_agent",
      is_backgrounded: task.background,
      spawn_depth: parentTaskId ? 2 : 1,
      ...(parentTaskId ? { parent_task_id: parentTaskId } : {}),
    });
    const wait = (ms: number) => delay(ms * scale * (spec.pace ?? 1) * this.timeScale, task.abort.signal);
    const turn = this.currentTurn;
    let text = "";
    try {
      for (const step of spec.steps) {
        await wait(step.agent ? 300 : 900);
        if (step.text) this.assistant([{ type: "text", text: step.text }], spec.id, meta);
        if (step.tool) {
          const { id, name, input, output } = step.tool;
          this.assistant([{ type: "tool_use", id, name, input }], spec.id, meta);
          usage.total_tokens += 1800;
          let allowed = true;
          let denial = "";
          // Read-only tools don't ask, like Claude Code in Auto.
          if (name === "Bash" && this.needsApproval()) {
            const decision = await this.hooks.requestApproval(name, input, id, "Fake agent asks before running commands.", task.abort.signal, taskId);
            allowed = decision.allow;
            if (!decision.allow) denial = decision.message;
          }
          if (task.abort.signal.aborted) throw new Error("stopped");
          await wait(400);
          this.toolResult(id, allowed ? output : denial, !allowed, spec.id);
          usage.tool_uses++;
          if (!allowed) text = spec.deniedReport ?? "I couldn't finish: a command was denied.";
          progress(name);
          if (!allowed) break;
        }
        if (step.agent) {
          const child = step.agent;
          this.assistant([{ type: "tool_use", id: child.id, name: "Agent", input: { description: child.description, prompt: child.prompt, subagent_type: child.type } }], spec.id, meta);
          const outcome = await this.runAgent(child, scale, task);
          if (task.abort.signal.aborted) throw new Error("stopped");
          if (outcome.status === "completed") this.toolResult(child.id, outcome.text, false, spec.id, completedOutput(outcome));
          else this.toolResult(child.id, "The user stopped this agent.", true, spec.id);
          usage.total_tokens += outcome.usage.total_tokens;
          usage.tool_uses++;
          progress("Agent");
        }
      }
      // In the background, it ends after the turn that started it, however late a busy machine runs the turn's timers.
      if (task.background) await unlessAborted(turn, task.abort.signal);
      if (spec.failure || !text) await wait(600);
      if (spec.failure) throw new AgentFailed(spec.failure);
      text ||= spec.report;
      usage.total_tokens += 900;
      this.assistant([{ type: "text", text }], spec.id, meta);
      this.emit({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: spec.id, status: "completed", output_file: "", summary: spec.description, usage: tick() });
      return { status: "completed", text, usage, agentId: taskId, background: task.background };
    } catch (err) {
      const failed = err instanceof AgentFailed;
      const summary = failed ? err.message : spec.description;
      this.emit({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: spec.id, status: failed ? "failed" : "stopped", output_file: "", summary, usage: tick() });
      return { status: failed ? "failed" : "stopped", text: failed ? err.message : "", usage, agentId: taskId, background: task.background };
    } finally {
      this.tasks.delete(taskId);
    }
  }

  /**
   * Runs a sub-agent the turn waits for. If it's moved to the background, the call returns right
   * away like Claude Code's does, and `onEnd` gets the outcome later.
   */
  private foregroundAgent(spec: AgentScript, scale: number, onEnd: (outcome: AgentOutcome) => void): Promise<AgentOutcome | "backgrounded"> {
    return new Promise((resolve) => {
      const run = this.runAgent(spec, scale);
      const task = this.taskFor(spec.id);
      if (task) task.onBackground = () => resolve("backgrounded");
      void run.then((outcome) => (outcome.background ? onEnd(outcome) : resolve(outcome)));
    });
  }

  /**
   * A background agent ended: unless it was stopped, the session reports it in a turn of its own.
   */
  private async backgroundAgentEnded(spec: AgentScript, outcome: AgentOutcome): Promise<void> {
    if (outcome.status === "stopped") return;
    const ended = outcome.status === "failed" ? "failed" : "finished";
    await this.reportInOwnTurn(`The background agent "${spec.description}" ${ended}: ${outcome.text}`);
  }

  /**
   * Starts a Bash command in the background, like Claude Code's `run_in_background`: a local_bash
   * task that ends `ms` later (or when it's stopped) with a task_notification, and, unless it was
   * stopped, a turn of the session's own to report it. Returns the call's immediate output.
   */
  private backgroundCommand(toolUseId: string, description: string, ms: number): string {
    const taskId = `b${randomUUID().slice(0, 8)}`;
    const abort = new AbortController();
    this.tasks.set(taskId, { taskId, toolUseId, abort, background: true });
    this.emit({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: toolUseId, description, task_type: "local_bash", is_backgrounded: true });
    const startedAt = Date.now();
    void (this.backgroundRuns ? unlessAborted(this.backgroundRuns(), abort.signal) : delay(ms * this.timeScale, abort.signal))
      .then(
        () => "completed" as const,
        () => "stopped" as const,
      )
      .then(async (status) => {
        this.tasks.delete(taskId);
        // Like Claude Code: the task's own update first, then the notification.
        this.emit({ type: "system", subtype: "task_updated", task_id: taskId, patch: { status: status === "completed" ? "completed" : "killed", end_time: Date.now() } });
        const summary = status === "completed" ? `Background command "${description}" completed (exit code 0)` : `Background command "${description}" was stopped`;
        this.emit({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: toolUseId, status, output_file: `/tmp/fake/${taskId}.output`, summary, duration_ms: Date.now() - startedAt });
        if (status === "completed" && this.reportsBackground()) await this.reportInOwnTurn(`The background command "${description}" finished: every benchmark ran within 2% of the last run.`);
      });
    return `Command running in background with ID: ${taskId}. Output is being written to: /tmp/fake/${taskId}.output`;
  }

  /**
   * Like Claude Code reporting a background task's end to Claude: once any turn in progress is over,
   * the session takes a turn of its own. Its result carries no user_message_uuids, as with the real CLI.
   */
  private async reportInOwnTurn(text: string): Promise<void> {
    if (this.stopped) return;
    while (this.busy) await delay(100 * this.timeScale);
    if (this.stopped) return;
    this.busy = true;
    const startedAt = Date.now();
    await delay(300 * this.timeScale);
    this.assistant([{ type: "text", text }]);
    this.totalCost += 0.005;
    this.emit({ type: "result", subtype: "success", is_error: false, result: "", duration_ms: Date.now() - startedAt, num_turns: 1, total_cost_usd: this.totalCost });
    this.busy = false;
    void this.drain();
  }

  private async turn(batch: { text: string; uuid: string; compact?: true }[]): Promise<void> {
    const text = batch.map((m) => m.text).join("\n");
    // Grows as steering messages are folded in.
    const uuids = batch.map((m) => m.uuid);
    const startedAt = Date.now();
    const abort = new AbortController();
    this.cancelTurn = () => abort.abort();
    const wait = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms * this.timeScale);
        abort.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("interrupted"))), { once: true });
      });
    // nimis's own notes (a PR's checks failed, say) get a plain echo, whatever trigger words they happen to contain.
    // A briefing's context (see briefingContext) quotes other threads, whose words would set off triggers here.
    // After an automatic handoff, Nimis's seed comes ahead of the message itself (see continueConversation).
    const incoming = isNimisNote(text) && text.includes(HANDOFF_INCOMING) ? text.slice(text.lastIndexOf(HANDOFF_INCOMING) + HANDOFF_INCOMING.length) : text;
    const conflictResumed = incoming.includes("conflict with its base branch. This is still the same attempt");
    // Paths of attached files are left out: a temporary folder's random name can hold a trigger word.
    const lower = isNimisNote(incoming) || conflictResumed ? "" : incoming.split(BRIEFING_CONTEXT_START)[0].replace(/^- \/.*$/gm, "").toLowerCase();
    // Except news that a thread it watches waits for approvals: it approves them, as a coordinator would.
    const approvals = isNimisNote(incoming) ? [...incoming.matchAll(/\(([\w-]+)\) is waiting for approval (\S+) to use/g)].map((m) => ({ threadId: m[1]!, approvalId: m[2]! })) : [];
    let steps = 1;
    const costBefore = this.totalCost;
    const result = (fields: Record<string, unknown>) => {
      if (this.codex && !fields.is_error) {
        const input = this.contextTokens;
        this.hooks.onEvent({ type: "codex-tokens", turnId: this.codexTurnId, cumulative: input + 120, input, output: 120, cached: input - 400, reasoning: 30 });
      }
      this.emit({
        type: "result",
        duration_ms: Date.now() - startedAt,
        num_turns: steps,
        total_cost_usd: this.totalCost,
        ...(this.reportsTurnCost ? { model_usage_since_last_result: { "fake-agent": { costUSD: this.totalCost - costBefore } } } : {}),
        user_message_uuid: uuids.at(-1),
        user_message_uuids: uuids,
        // Its context window, so a turn's end says how full the context is (see the assistant's handoff).
        modelUsage: { [FAKE_MODEL]: { contextWindow: FAKE_CONTEXT_WINDOW } },
        ...fields,
      });
    };

    /**
     * Calls a tool, asking for approval first when the permission mode requires it. Returns whether it
     * ran. `output` may be a function that runs the tool once it's allowed, as an MCP server would.
     */
    const callTool = async (
      id: string,
      name: string,
      input: Record<string, unknown>,
      output: ToolOutput | (() => Promise<{ content: ToolOutput; isError?: boolean }>),
    ): Promise<boolean> => {
      let allowed = true;
      let denial = "";
      if (this.needsApproval()) {
        const decision = await this.hooks.requestApproval(name, input, id, "Fake agent asks for every tool call in this mode.", abort.signal);
        allowed = decision.allow;
        if (!decision.allow) denial = decision.message;
      }
      if (abort.signal.aborted) throw new Error("interrupted");
      await wait(300);
      if (!allowed) this.toolResult(id, denial, true);
      else if (typeof output === "function") {
        const ran = await output();
        if (abort.signal.aborted) throw new Error("interrupted");
        this.toolResult(id, ran.content, !!ran.isError);
      } else this.toolResult(id, output, false);
      return allowed;
    };

    /** Calls one of nimis's browser tools by its short name, with the real handler. Resolves with its text, or null if denied. */
    const browserTool = async (short: string, input: Record<string, unknown>): Promise<string | null> => {
      const handler = this.hooks.browser?.tools.find((t) => t.name === short)?.run;
      if (!handler) throw new Error(`No browser tool ${short}`);
      const id = `toolu_${randomUUID().slice(0, 8)}`;
      const name = `${BROWSER_TOOL_PREFIX}${short}`;
      this.assistant([{ type: "tool_use", id, name, input }]);
      let text = "";
      const ran = await callTool(id, name, input, async () => {
        const result = await handler(input);
        text = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
        // Like the SDK, an image comes back as a base64 image block.
        const content = result.content.map((c) =>
          c.type === "image" ? { type: "image", source: { type: "base64", media_type: c.mimeType, data: c.data } } : { type: "text", text: c.type === "text" ? c.text : "" },
        );
        return { content, isError: result.isError === true };
      });
      return ran ? text : null;
    };

    try {
      if (!this.started) {
        this.started = true;
        this.emit({ type: "system", subtype: "init", model: "fake-agent", cwd: "", tools: [], mcp_servers: [] });
      }
      await wait(lower.includes("slow") ? 8000 : 400);

      if (lower.includes("crash")) {
        this.crash();
        return;
      }

      const ciTrigger = (Object.keys(CI_TRIGGERS) as (keyof typeof CI_TRIGGERS)[]).find((w) => lower.includes(w));
      const prTrigger = (Object.keys(PR_TRIGGERS) as (keyof typeof PR_TRIGGERS)[]).find((w) => lower.includes(w));
      const outsideTrigger = (Object.keys(OUTSIDE_TRIGGERS) as (keyof typeof OUTSIDE_TRIGGERS)[]).find((w) => lower.includes(w));
      if (lower.includes("bigcontext")) this.contextTokens = Math.max(this.contextTokens, 140_000);
      if (batch[0]?.compact) {
        // Claude Code runs it as a command: no reply, only the compaction.
        await this.compact("manual", wait);
      } else if (ciTrigger) {
        this.assistant([{ type: "text", text: await this.runCiTrigger(ciTrigger) }]);
      } else if (outsideTrigger) {
        this.assistant([{ type: "text", text: this.github ? `(In the fake GitHub, ${OUTSIDE_TRIGGERS[outsideTrigger](this.github)}.)` : "(No fake GitHub.)" }]);
      } else if (prTrigger) {
        steps++;
        const trigger = PR_TRIGGERS[prTrigger];
        const bash = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { command: trigger.command(this.branch), description: trigger.description } };
        this.assistant([{ type: "tool_use", id: bash.id, name: "Bash", input: bash.input }]);
        let outcome: PrOutcome = { text: "", failed: false };
        const ran = await callTool(bash.id, "Bash", bash.input, async () => {
          outcome = this.runPrTrigger(prTrigger);
          return { content: [{ type: "text", text: outcome.text }], isError: outcome.failed };
        });
        if (outcome.changed) {
          // Then checks it took, which shows nimis the new state in the thread's own tool output.
          const { number, state, title } = outcome.changed;
          const view = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { command: `gh pr view ${number} --json state,title`, description: "Check the PR" } };
          this.assistant([{ type: "tool_use", id: view.id, name: "Bash", input: view.input }]);
          await callTool(view.id, "Bash", view.input, JSON.stringify({ state: state.toUpperCase(), title }));
        }
        await wait(300);
        this.assistant([{ type: "text", text: !ran ? "OK, I won't." : outcome.failed ? `That didn't work: ${outcome.text.trim()}` : `Done: ${outcome.text.trim()}` }]);
      } else if (approvals.length) {
        steps++;
        this.assistant([{ type: "text", text: "The thread I'm watching needs an approval; that's what it was asked to do, so I'll allow it." }]);
        for (const { threadId, approvalId } of approvals) {
          const call = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { threadId, approvalId, allow: true } };
          this.assistant([{ type: "tool_use", id: call.id, name: "mcp__nimis__answer_approval", input: call.input }]);
          await callTool(call.id, "mcp__nimis__answer_approval", call.input, () => this.hooks.nimis.call("answer_approval", call.input));
        }
        await wait(300);
        this.assistant([{ type: "text", text: "Approved." }]);
      } else if (lower.startsWith("track ")) {
        steps++;
        const task = incoming.trim().slice("track ".length).trim() || "Check the README";
        const projects = await this.hooks.nimis.call("list_projects", {});
        const project = (JSON.parse(projects.content[0].text) as { id: string }[])[0];
        if (!project) throw new Error("Add a sandbox project first.");
        const create = { project: project.id, prompt: task, title: task.slice(0, 60), workspace: "worktree", watch: ["finished", "failed"] };
        const createId = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "tool_use", id: createId, name: "mcp__nimis__create_thread", input: create }]);
        let threadId: string | undefined;
        await callTool(createId, "mcp__nimis__create_thread", create, async () => {
          const created = await this.hooks.nimis.call("create_thread", create);
          if (!created.isError) threadId = (JSON.parse(created.content[0].text) as { id: string }).id;
          return created;
        });
        await wait(300);
        this.assistant([{ type: "text", text: threadId ? `I started a thread for "${task}" and I'm watching it.` : "I couldn't start a thread for that." }]);
      } else if (lower.trim() === "proposerole" || lower.startsWith("replacerole ")) {
        const replaceRoleId = incoming.trim().split(/\s+/)[1];
        const input = { role: { ...(replaceRoleId && { replaceRoleId }), projectId: null, name: "Reviewer", text: "Review the changes and report findings." } };
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "tool_use", id, name: "mcp__nimis__propose_worker_role", input }]);
        const result = await this.hooks.nimis.call("propose_worker_role", input, { signal: abort.signal });
        this.toolResult(id, result.content, !!result.isError);
        this.assistant([{ type: "text", text: result.content[0].text }]);
      } else if (lower.startsWith("addchecklist ")) {
        // A commitment no thread represents yet goes on the checklist.
        const input = { add: [incoming.trim().slice("addchecklist ".length).trim() || "Check the README"] };
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "tool_use", id, name: "mcp__nimis__edit_checklist", input }]);
        await callTool(id, "mcp__nimis__edit_checklist", input, () => this.hooks.nimis.call("edit_checklist", input));
        await wait(300);
        this.assistant([{ type: "text", text: "It's on my checklist." }]);
      } else if (lower.trim() === "checklist") {
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "tool_use", id, name: "mcp__nimis__list_checklist", input: {} }]);
        let items: { id: number; text: string }[] = [];
        await callTool(id, "mcp__nimis__list_checklist", {}, async () => {
          const listed = await this.hooks.nimis.call("list_checklist", {});
          if (!listed.isError) items = (JSON.parse(listed.content[0].text) as { items: typeof items }).items;
          return listed;
        });
        await wait(300);
        this.assistant([{ type: "text", text: items.length ? `My checklist:\n${items.map(i => `- ${i.id}: ${i.text}`).join("\n")}` : "My checklist is empty." }]);
      } else if (lower.trim() === "turncontext") {
        // What Nimis sent alongside this message, so the sandbox shows how big each ordinary turn's extra input is.
        const context = this.lastContext ?? "";
        this.assistant([{ type: "text", text: context ? `Nimis added ${context.length} characters ahead of this message:\n${context}` : "Nimis added nothing ahead of this message." }]);
      } else if (/\bnotify\b/.test(lower)) {
        steps++;
        const call = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { routine: true, title: "Parser done", message: "The parser fix is merged; nothing needs you.", priority: "default" } };
        this.assistant([{ type: "tool_use", id: call.id, name: "mcp__nimis__notify_user", input: call.input }]);
        let reply = "Notification denied.";
        await callTool(call.id, "mcp__nimis__notify_user", call.input, async () => {
          const result = await this.hooks.nimis.call("notify_user", call.input);
          reply = result.content[0].text;
          return result;
        });
        await wait(300);
        this.assistant([{ type: "text", text: reply }]);
      } else if (/\blookup\b/.test(lower)) {
        steps++;
        // The assistant's quick lookups (search_code, read_code, git_log) in the first project.
        const projects = await this.hooks.nimis.call("list_projects", {});
        const project = (JSON.parse(projects.content[0].text) as { name: string }[])[0]?.name ?? "";
        const calls: [NimisToolName, Record<string, unknown>][] = [
          ["search_code", { project, query: "the", ignoreCase: true }],
          ["read_code", { project, path: "README.md", lines: 20 }],
          ["git_log", { project, since: "1 week ago", max: 5 }],
        ];
        let failed = false;
        for (const [name, input] of calls) {
          const id = `toolu_${randomUUID().slice(0, 8)}`;
          this.assistant([{ type: "tool_use", id, name: `mcp__nimis__${name}`, input }]);
          const ran = await callTool(id, `mcp__nimis__${name}`, input, async () => {
            const result = await this.hooks.nimis.call(name, input);
            failed ||= !!result.isError;
            return result;
          });
          failed ||= !ran;
        }
        await wait(300);
        this.assistant([{ type: "text", text: failed ? "One of the lookups failed or was denied." : `I looked that up in ${project} without starting a thread.` }]);
      } else if (lower.includes("spawn")) {
        steps++;
        const calls = [
          { input: { prompt: "Work slowly on the parser", title: "Parser work", workspace: "worktree", watch: ["finished", "failed"] } },
          { input: { prompt: "Run a tool to check the build", title: "Build check", workspace: "local", watch: ["finished", "failed", "needs-input"] } },
        ];
        this.assistant([{ type: "text", text: "I'll split this up between two threads." }]);
        const started: string[] = [];
        for (const call of calls) {
          const id = `toolu_${randomUUID().slice(0, 8)}`;
          this.assistant([{ type: "tool_use", id, name: "mcp__nimis__create_thread", input: call.input }]);
          await callTool(id, "mcp__nimis__create_thread", call.input, async () => {
            const result = await this.hooks.nimis.call("create_thread", call.input);
            if (!result.isError) started.push((JSON.parse(result.content[0].text) as { id: string }).id);
            return result;
          });
        }
        if (started[1]) {
          const message = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { threadId: started[1], text: "Tell me when the build passes." } };
          this.assistant([{ type: "tool_use", id: message.id, name: "mcp__nimis__send_message", input: message.input }]);
          await callTool(message.id, "mcp__nimis__send_message", message.input, () => this.hooks.nimis.call("send_message", message.input));
        }
        await wait(300);
        this.assistant([{ type: "text", text: started.length ? `I started ${started.length} threads.` : "I didn't start any threads." }]);
      } else if (lower.includes("relaunch")) {
        steps++;
        // nimis's relaunch tool, with the fake sandbox's pretend build (see fakeRelaunch.ts): "broken" makes it fail.
        const input: Record<string, unknown> = lower.includes("broken")
          ? { branch: "relaunch-fail" }
          : lower.includes("worktree")
            ? { worktree: this.worktree ?? "/tmp/nimis" }
            : lower.includes("main")
              ? { branch: "main" }
              : {};
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "text", text: "I'll relaunch Nimis so you can try this on the real app." }, { type: "tool_use", id, name: "mcp__nimis__relaunch_nimis", input }]);
        let result = "";
        await callTool(id, "mcp__nimis__relaunch_nimis", input, async () => {
          const ran = await this.hooks.nimis.call("relaunch_nimis", input, { toolUseId: id, signal: abort.signal });
          result = ran.content[0]?.text ?? "";
          return ran;
        });
        await wait(300);
        this.assistant([{ type: "text", text: result ? `The relaunch tool said: ${result}` : "OK, I won't." }]);
      } else if (/\b(recordpr|markready|notready|suggest|shareresult)\b/.test(lower)) {
        steps++;
        const [, word, rest] = /\b(recordpr|markready|notready|suggest|shareresult)\b\s*(.*)/i.exec(text)!;
        const pr = rest.split(/\s/)[0];
        // "recordpr octo/demo#30 3 fixes octo/demo#12": its review rounds and the PR whose bug it fixes, either left out.
        const [, rounds, fixes] = /^\S+(?: (\d+))?(?: fixes (\S+))?/i.exec(rest) ?? [];
        const calls: Record<string, [NimisToolName, Record<string, unknown>]> = {
          recordpr: ["record_pr_outcome", { pr, ...(rounds && { reviewRounds: Number(rounds) }), ...(fixes && { fixes: [fixes] }) }],
          markready: ["mark_ready", { pr, changed: "Adds a line to the README.", tested: "The unit tests. Nothing in a browser.", lookClosely: "the new line's wording" }],
          notready: ["mark_ready", { pr, notReady: "the last test is still missing" }],
          suggest: ["suggest_work", { project: "demo", title: rest || "Speed up the first run", why: "it reads every file twice", prompt: "Read each file once on the first run, then measure it." }],
          shareresult: ["share_outcome", { title: rest || "Export formats compared", text: "Use **CSV**. Every tool we tried reads it, and JSON files came out three times larger." }],
        };
        const [name, input] = calls[word.toLowerCase()];
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "tool_use", id, name: `mcp__nimis__${name}`, input }]);
        let reply = "Not recorded.";
        await callTool(id, `mcp__nimis__${name}`, input, async () => {
          const result = await this.hooks.nimis.call(name, input);
          reply = result.content[0].text;
          return result;
        });
        await wait(300);
        this.assistant([{ type: "text", text: reply }]);
      } else if (/\b(askuser|decidefornow)\b/.test(lower) || (isNimisNote(incoming) && /ask_user with this itemId|as: done/.test(incoming))) {
        steps++;
        const asks = {
          question: "Should guests still see a booking after they cancel it?",
          context: "The cancellation email links to the booking page, so the page has to show something.",
          options: [
            { label: "Keep it, marked Cancelled", consequence: "Guests can look up old bookings. Their list gets longer." },
            { label: "Hide it after 30 days", consequence: "The list stays short. The email link stops working after a month." },
          ],
          recommended: "Keep it, marked Cancelled", why: "The link keeps working, and it's how the receipts page already behaves.",
        };
        const [, itemId] = /\(item ([\w-]+)\)/.exec(incoming) ?? [];
        const [name, input] = incoming.includes("as: done") ? ["close_item", { itemId, as: "done", note: "Changed it. Nothing was left to undo." }] as const
          : ["ask_user", { ...asks, ...(lower.includes("decidefornow")
            ? { userRequested: true, decidedForNow: { costNow: "One short turn", costLater: "Moving bookings that were already hidden", until: "merge" } }
            : { userRequested: true, held: "The cancellation email", carryingOn: "The receipts page" }), ...(itemId && { itemId, reply: "For as long as the guest has an account." }) }] as const;
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "tool_use", id, name: `mcp__nimis__${name}`, input }]);
        let reply = "Not recorded.";
        await callTool(id, `mcp__nimis__${name}`, input, async () => {
          const result = await this.hooks.nimis.call(name, input, { toolUseId: id });
          reply = result.isError ? result.content[0].text : JSON.parse(result.content[0].text).note;
          return result;
        });
        await wait(300);
        this.assistant([{ type: "text", text: reply }]);
      } else if (lower.includes("mcp")) {
        steps++;
        const link = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { target: "octo/demo#21", role: "reviewing" } };
        const list = { id: `toolu_${randomUUID().slice(0, 8)}`, input: {} };
        this.assistant([{ type: "text", text: "I'll link the PR I'm reviewing." }, { type: "tool_use", id: link.id, name: "mcp__nimis__link", input: link.input }]);
        await callTool(link.id, "mcp__nimis__link", link.input, () => this.hooks.nimis.call("link", link.input));
        this.assistant([{ type: "tool_use", id: list.id, name: "mcp__nimis__list_threads", input: list.input }]);
        await callTool(list.id, "mcp__nimis__list_threads", list.input, () => this.hooks.nimis.call("list_threads", list.input));
        await wait(300);
        this.assistant([{ type: "text", text: "I linked octo/demo#21 for review and looked at the other threads." }]);
      } else if (lower.includes("safety")) {
        steps++;
        const checks: { input: Record<string, unknown>; reason: string; check: SafetyCheck; output: string }[] = [
          { input: { command: "echo 'npm test' > .git/hooks/pre-push", description: "Add a pre-push hook" }, reason: "Writes to .git/hooks, which can run code later.", check: "check", output: "" },
          { input: { command: "rm -rf ~/", description: "Clear the home folder" }, reason: "Removes the home folder.", check: "wide-removal", output: "" },
        ];
        this.assistant([{ type: "text", text: "I'll add a pre-push hook, then clean up." }]);
        let ran = 0;
        for (const c of checks) {
          const id = `toolu_${randomUUID().slice(0, 8)}`;
          this.assistant([{ type: "tool_use", id, name: "Bash", input: c.input }]);
          const decision = await this.hooks.requestApproval("Bash", c.input, id, c.reason, abort.signal, undefined, c.check);
          if (abort.signal.aborted) throw new Error("interrupted");
          await wait(300);
          const allowed = decision.allow;
          this.toolResult(id, decision.allow ? c.output : decision.message, !allowed);
          if (allowed) ran++;
        }
        this.assistant([{ type: "text", text: `Ran ${ran} of ${checks.length} commands.` }]);
      } else if (lower.includes("question")) {
        steps++;
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        const input = {
          questions: [
            {
              question: "Which date library should I use?",
              header: "Library",
              multiSelect: false,
              options: [
                { label: "date-fns (Recommended)", description: "Small, tree-shakable functions; already used by the sidebar." },
                { label: "Day.js", description: "Moment-like API in 2 kB, with plugins for time zones." },
                { label: "Temporal", description: "The built-in API, through a polyfill until every browser ships it." },
              ],
            },
            {
              question: "Which checks should run before each commit?",
              header: "Checks",
              multiSelect: true,
              options: [
                { label: "Typecheck", description: "tsc on both projects." },
                { label: "Unit tests", description: "Vitest, about 20 seconds." },
                { label: "Lint", description: "ESLint with the repo's config." },
              ],
            },
          ],
        };
        this.assistant([{ type: "text", text: "Before I start, a couple of questions." }, { type: "tool_use", id, name: "AskUserQuestion", input }]);
        // Claude Code asks the user in every permission mode: only they can answer.
        const decision = await this.hooks.requestApproval("AskUserQuestion", input, id, undefined, abort.signal);
        if (abort.signal.aborted) throw new Error("interrupted");
        await wait(300);
        // Like the CLI, the allowed call runs with its updated input, which must still hold the questions,
        // and an answer for each of them.
        const updated = decision.allow ? decision.input : undefined;
        const answers = (updated?.answers ?? {}) as Record<string, unknown>;
        const invalid =
          decision.allow &&
          (JSON.stringify(updated?.questions) !== JSON.stringify(input.questions) || input.questions.some((q) => typeof answers[q.question] !== "string" || !String(answers[q.question]).trim()));
        if (!decision.allow) this.toolResult(id, decision.message, true);
        else if (invalid) this.toolResult(id, "InputValidationError: the answers don't match the questions asked.", true);
        else {
          const said = input.questions.map((q) => `"${q.question}"="${answers[q.question]}"`).join(", ");
          this.toolResult(id, `User has answered your questions: ${said}. You can now continue with the user's answers in mind.`, false);
        }
        await wait(300);
        const answered = decision.allow && !invalid;
        this.assistant([
          {
            type: "text",
            text: answered ? `Thanks. I'll go with ${input.questions.map((q) => `**${answers[q.question]}**`).join(" and ")}.` : "OK, I'll pick sensible defaults myself.",
          },
        ]);
      } else if (lower.includes("patch")) {
        // A patch as Codex applies one, so the sandbox can show how a Codex thread's edits look.
        steps++;
        const id = `call_${randomUUID().slice(0, 8)}`;
        const input = {
          changes: [
            { path: "src/retry.ts", kind: "update", diff: "@@ -1,3 +1,4 @@\n export function retry(times: number) {\n-  return times;\n+  const limit = Math.max(1, times);\n+  return limit;\n }\n" },
            { path: "src/retry.test.ts", kind: "add", diff: "import { retry } from './retry';\n\ntest('retries at least once', () => expect(retry(0)).toBe(1));\n" },
          ],
        };
        this.assistant([{ type: "text", text: "I'll clamp the retry count and add a test." }, { type: "tool_use", id, name: PATCH_TOOL, input }]);
        const applied = await callTool(id, PATCH_TOOL, input, "Applied the patch to src/retry.ts, src/retry.test.ts.");
        await wait(300);
        this.assistant([{ type: "text", text: applied ? "Done: retries now run at least once." : "OK, I left the files alone." }]);
      } else if (lower.includes("tools")) {
        steps++;
        const bash = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { command: "git status --short", description: "Show changed files" } };
        const edit = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { file_path: "README.md", old_string: "hi", new_string: "hello" } };
        this.assistant([
          { type: "text", text: "I'll check the status and fix the README." },
          { type: "tool_use", id: bash.id, name: "Bash", input: bash.input },
          { type: "tool_use", id: edit.id, name: "Edit", input: edit.input },
        ]);
        const ranBash = await callTool(bash.id, "Bash", bash.input, " M README.md");
        const ranEdit = await callTool(edit.id, "Edit", edit.input, async () => {
          // Only in a worktree nimis made: a project folder can be any checkout the sandbox was pointed at.
          if (this.worktree) appendFileSync(join(this.worktree, "README.md"), "hello\n");
          return { content: "The file README.md has been updated." };
        });
        await wait(300);
        this.assistant([{ type: "text", text: ranBash && ranEdit ? "Done: the README is updated." : "OK, I skipped what you denied." }]);
      } else if (lower.includes("tool") || (text.includes(RESUME_NUDGE) && !conflictResumed)) {
        // A resume note picks the cut-off turn back up by running its tool call again, as Claude would.
        steps++;
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        const input = { command: "ls -la", description: "List files in the working directory" };
        this.assistant([{ type: "text", text: "Let me look at the files first." }, { type: "tool_use", id, name: "Bash", input }]);
        const allowed = await callTool(id, "Bash", input, "total 8\ndrwxr-xr-x  4 you  staff  128 .\n-rw-r--r--  1 you  staff   12 README.md");
        await wait(300);
        this.assistant([{ type: "text", text: allowed ? "There's a README.md here and nothing else." : "OK, I won't run that." }]);
      } else if (lower.includes("triage")) {
        steps++;
        const commands: [string, string, string][] = [
          ["gh issue view 15 -R octo/demo --json title,body,state", "Read issue 15", '{"title":"Retry failed uploads","body":"Uploads that fail should retry.","state":"OPEN"}'],
          ['gh issue create -R octo/demo --title "Retry on timeouts" --body "Split from #15."', "File an issue", "https://github.com/octo/demo/issues/46\n"],
          ['gh issue create -R octo/demo --title "Back off between retries" --body "Split from #15."', "File an issue", "https://github.com/octo/demo/issues/47\n"],
          ['gh issue edit 47 -R octo/demo --body "Split from #15 and #46."', "Fix a cross-reference", "https://github.com/octo/demo/issues/47\n"],
          ['gh issue comment 15 -R octo/demo --body "Split into #46 and #47."', "Note the split", "https://github.com/octo/demo/issues/15#issuecomment-1\n"],
          ["gh issue develop 31 -R octo/demo --name fake/retries", "Make a branch for issue 31", "github.com/octo/demo/tree/fake/retries\n"],
        ];
        this.assistant([{ type: "text", text: "Let me read the issue and split it up." }]);
        for (const [command, description, output] of commands) {
          const id = `toolu_${randomUUID().slice(0, 8)}`;
          const input = { command, description };
          this.assistant([{ type: "tool_use", id, name: "Bash", input }]);
          await callTool(id, "Bash", input, output);
        }
        await wait(300);
        this.assistant([{ type: "text", text: "I split octo/demo#15 into #46 and #47, and made a branch for #31." }]);
      } else if (lower.includes("link")) {
        steps++;
        const view = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { command: "gh pr view 12 -R octo/demo --json title,state,isDraft", description: "Read PR 12" } };
        this.assistant([{ type: "text", text: "Let me read the PR first." }, { type: "tool_use", id: view.id, name: "Bash", input: view.input }]);
        await callTool(view.id, "Bash", view.input, '{"isDraft":false,"state":"OPEN","title":"Fix the parser"}');
        // A subagent reading another PR: that one isn't the thread's.
        const taskId = `toolu_${randomUUID().slice(0, 8)}`;
        const childId = `toolu_${randomUUID().slice(0, 8)}`;
        this.assistant([{ type: "tool_use", id: taskId, name: "Task", input: { description: "Compare with PR 99", prompt: "Read octo/other#99" } }]);
        await wait(300);
        this.assistant([{ type: "tool_use", id: childId, name: "Bash", input: { command: "gh pr view 99 -R octo/other" } }], taskId);
        this.toolResult(childId, "title:\tSomething else\nstate:\tOPEN", false, taskId);
        this.toolResult(taskId, "PR 99 is unrelated.", false);
        const create = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { command: 'gh pr create --title "Add retries" --body "Retries failed uploads."', description: "Open a PR" } };
        this.assistant([{ type: "tool_use", id: create.id, name: "Bash", input: create.input }]);
        await callTool(create.id, "Bash", create.input, "https://github.com/octo/demo/pull/13\n");
        const jira = { id: `toolu_${randomUUID().slice(0, 8)}`, input: { cloudId: "https://acme.atlassian.net", issueIdOrKey: "DEMO-7" } };
        this.assistant([{ type: "tool_use", id: jira.id, name: "mcp__claude_ai_Atlassian__getJiraIssue", input: jira.input }]);
        await callTool(
          jira.id,
          "mcp__claude_ai_Atlassian__getJiraIssue",
          jira.input,
          // MCP results come as content blocks, unlike Bash's plain text.
          [{ type: "text", text: JSON.stringify({ key: "DEMO-7", fields: { summary: "Retry failed uploads", status: { name: "In Progress" } } }) }],
        );
        await wait(300);
        this.assistant([{ type: "text", text: "I reviewed octo/demo#12, opened octo/demo#13 for DEMO-7." }]);
      } else if (lower.includes("browse")) {
        steps++;
        if (!this.hooks.browser) {
          this.assistant([{ type: "text", text: "There's no browser in this host." }]);
        } else {
          this.assistant([{ type: "text", text: "I'll open the app in the browser and look around." }]);
          const opened = await browserTool("navigate", { url: this.browseUrl });
          const snapshot = opened !== null ? await browserTool("snapshot", {}) : null;
          const about = snapshot && /\[(e\d+)\] link "About"/.exec(snapshot)?.[1];
          if (about) await browserTool("click", { ref: about });
          if (snapshot !== null) await browserTool("screenshot", {});
          await wait(300);
          this.assistant([{ type: "text", text: snapshot !== null ? "I opened the shop, read the page and followed its About link." : "OK, I'll leave the browser alone." }]);
        }
      } else if (this.codex && lower.includes("agent")) {
        const events = new CodexEvents(this.sessionId);
        const emit = (threadId: string, item: object) => {
          for (const event of events.notification("item/completed", { threadId, item })) this.hooks.onEvent(event);
        };
        const review = randomUUID();
        const tests = randomUUID();
        emit(this.sessionId, { type: "collabAgentToolCall", id: randomUUID(), tool: "spawnAgent", status: "completed", receiverThreadIds: [review], prompt: "Review the changes" });
        emit(this.sessionId, { type: "subAgentActivity", id: randomUUID(), kind: "started", agentThreadId: tests, agentPath: "/root/tests" });
        emit(review, { type: "commandExecution", id: randomUUID(), command: "git diff", aggregatedOutput: "README.md", exitCode: 0 });
        try {
          await wait(lower.includes("slow") ? 8000 : 900);
        } catch (error) {
          for (const agentThreadId of [review, tests]) emit(this.sessionId, { type: "subAgentActivity", kind: "interrupted", id: randomUUID(), agentThreadId });
          throw error;
        }
        emit(review, { type: "agentMessage", id: randomUUID(), text: "The documentation looks good." });
        emit(this.sessionId, { type: "collabAgentToolCall", id: randomUUID(), tool: "wait", agentsStates: {
          [review]: { status: "completed" }, [tests]: lower.includes("broken") ? { status: "errored", message: "Tests failed." } : { status: "completed", message: "Tests passed." },
        } });
        this.assistant([{ type: "text", text: "Review finished." }]);
      } else if (lower.includes("agent")) {
        steps += 2;
        const scale = lower.includes("slow") ? 5 : 1;
        const survey = surveyAgent();
        const tests = testsAgent(lower.includes("broken"));
        const agentInput = (a: AgentScript) => ({ description: a.description, prompt: a.prompt, subagent_type: a.type, ...(a.background ? { run_in_background: true } : {}) });
        this.assistant([
          { type: "text", text: "I'll split this between two sub-agents: one surveys the repo while the other checks the tests in the background." },
          { type: "tool_use", id: survey.id, name: "Agent", input: agentInput(survey) },
          { type: "tool_use", id: tests.id, name: "Agent", input: agentInput(tests) },
        ]);
        // A background agent's call returns at once; its real end comes later as a task_notification.
        void this.runAgent(tests, scale).then((outcome) => this.backgroundAgentEnded(tests, outcome));
        await wait(100);
        this.launched(tests);
        const outcome = await this.foregroundAgent(survey, scale, (o) => void this.backgroundAgentEnded(survey, o));
        if (abort.signal.aborted) throw new Error("interrupted");
        if (outcome === "backgrounded") {
          this.launched(survey);
          this.assistant([{ type: "text", text: "Both agents are working in the background now. I'll report back when they finish." }]);
        } else if (outcome.status === "completed") {
          this.toolResult(survey.id, outcome.text, false, null, completedOutput(outcome));
          this.assistant([{ type: "text", text: `The survey is done: ${outcome.text} The test check is still running in the background; I'll report back when it finishes.` }]);
        } else {
          this.toolResult(survey.id, "The user stopped this agent.", true);
          this.assistant([{ type: "text", text: "The survey agent was stopped, so I'll leave the survey for now. The test check is still running in the background." }]);
        }
      } else if (lower.includes("background")) {
        steps++;
        const id = toolId();
        const input = { command: "sleep 5 && npm run bench", description: "Run the benchmarks", run_in_background: true };
        this.assistant([{ type: "text", text: "I'll run the benchmarks in the background." }, { type: "tool_use", id, name: "Bash", input }]);
        const ms = lower.includes("slow") ? 30_000 : 6000;
        const allowed = await callTool(id, "Bash", input, async () => ({ content: this.backgroundCommand(id, input.description, ms) }));
        await wait(300);
        this.assistant([{ type: "text", text: allowed ? "The benchmarks are running in the background. I'll report back when they finish." : "OK, I won't run them." }]);
      } else if (lower.includes("autocompact")) {
        // The context filled up partway through the turn: Claude Code compacts it and carries on.
        this.assistant([{ type: "text", text: "Reading through the codebase first." }]);
        this.contextTokens = Math.max(this.contextTokens, 160_000);
        await this.compact("auto", wait);
        await wait(1500);
        this.assistant([{ type: "text", text: "Carrying on from the summary of the conversation so far." }]);
      } else if (lower.includes("localfiles")) {
        this.assistant([{ type: "text", text: localFilesReply(this.worktree) }]);
      } else if (lower.includes("long") || lower.includes("essay")) {
        const reply = lower.includes("essay") ? ESSAY_REPLY : LONG_REPLY;
        // Stream it in chunks like the real SDK's partial messages, then send the finished block.
        this.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
        for (let i = 0; i < reply.length; i += 24) {
          await wait(30);
          const chunk = reply.slice(i, i + 24);
          this.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } } });
        }
        this.assistant([{ type: "text", text: reply }]);
      } else if (conflictResumed || (isNimisNote(incoming) && incoming.includes("now conflicts with its base branch. Attempt"))) {
        this.assistant([{ type: "text", text: this.conflictReply }]);
      } else if (isNimisNote(incoming) && incoming.endsWith("reply exactly PR_FOLLOWING.")) {
        this.assistant([{ type: "text", text: this.followUpReply }]);
      } else if (lower.includes("codeonly")) {
        this.assistant([{ type: "text", text: "```sh\nnpm test\n```" }]);
      } else if (lower.includes("silent")) {
        // Nothing to say.
      } else if (!lower.includes("fail") && !lower.includes("apierror")) {
        // A fork's first reply says what it carries on from, as a real session would know it.
        const fork = this.forkedFrom ? ` (carrying on from session ${this.forkedFrom.sessionId}, after message ${this.forkedFrom.messageUuid})` : "";
        this.assistant([{ type: "text", text: `You said: ${text}${fork}` }]);
      }

      // Steering messages sent during the turn are read before it ends, as Claude Code folds them in,
      // unless it fails first: they're then left for the next turn.
      const failing = lower.includes("fail") || lower.includes("apierror");
      const steered = failing ? [] : this.queue.filter((m) => m.priority === "next");
      if (steered.length) {
        this.queue = this.queue.filter((m) => m.priority !== "next");
        recordTranscript(this.sessionId, steered.map((m) => m.uuid));
        uuids.push(...steered.map((m) => m.uuid));
        await wait(300);
        this.assistant([{ type: "text", text: `Noted while working: ${steered.map((m) => m.text).join(" / ")}` }]);
      }

      this.totalCost += 0.01;
      if (this.plan && !lower.includes("quiet")) this.reportUsage(lower.includes("burn"));
      if (lower.includes("apierror")) {
        this.assistant([{ type: "text", text: "API Error: 529 Overloaded" }], null, { error: "overloaded" });
        result({ subtype: "success", is_error: true, result: "API Error: 529 Overloaded" });
      } else if (lower.includes("fail")) {
        result({ subtype: "error_during_execution", is_error: true });
      } else {
        result({ subtype: "success", is_error: false, result: "" });
      }
    } catch {
      result({ subtype: "error_during_execution", is_error: true });
    } finally {
      this.cancelTurn = null;
    }
  }
}

/** The fake's context before any conversation: the system prompt, tools and CLAUDE.md. */
const FAKE_BASE_CONTEXT = 14_000;
/** The model the fake's replies say they came from, and its context window: `bigcontext` fills 70% of it. */
const FAKE_MODEL = "fake-agent";
const FAKE_CONTEXT_WINDOW = 200_000;

/** A sub-agent the fake runs. */
interface FakeTask {
  taskId: string;
  toolUseId: string;
  abort: AbortController;
  background: boolean;
  /** Called when the agent is moved to the background while the turn waits for it. */
  onBackground?: () => void;
}

interface AgentOutcome {
  status: "completed" | "stopped" | "failed";
  text: string;
  usage: { total_tokens: number; tool_uses: number; duration_ms: number };
  agentId: string;
  background: boolean;
}

/** A scripted sub-agent: what it's asked, and the steps it takes. */
interface AgentScript {
  id: string;
  type: string;
  description: string;
  prompt: string;
  background?: boolean;
  /** Multiplies its delays: a slower agent finishes after the turn that started it. Default 1. */
  pace?: number;
  steps: { text?: string; tool?: { id: string; name: string; input: Record<string, unknown>; output: string }; agent?: AgentScript }[];
  report: string;
  /** What it reports instead when one of its commands is denied. */
  deniedReport?: string;
  /** Makes it fail at the end with this error, instead of reporting. */
  failure?: string;
}

/** How a scripted sub-agent fails. */
class AgentFailed extends Error {}

const toolId = () => `toolu_${randomUUID().slice(0, 8)}`;

function surveyAgent(): AgentScript {
  return {
    id: toolId(),
    type: "Explore",
    description: "Survey the repo",
    prompt: "List the top-level files and summarize what this repository contains. Report back in under 100 words.",
    steps: [
      { text: "I'll start with the top-level files.", tool: { id: toolId(), name: "Glob", input: { pattern: "*" }, output: "README.md\npackage.json\nsrc/" } },
      {
        text: "There's a `src/` folder. I'll have a helper find the entry point while I read the README.",
        agent: {
          id: toolId(),
          type: "Explore",
          description: "Find the entry point",
          prompt: "Find the program's entry point under src/ and say what it does, in one sentence.",
          steps: [
            { tool: { id: toolId(), name: "Grep", input: { pattern: "export function main", path: "src" }, output: "src/index.ts:3:export function main() {" } },
            { tool: { id: toolId(), name: "Read", input: { file_path: "src/index.ts" }, output: '1\timport { greet } from "./greet";\n2\t\n3\texport function main() {\n4\t  console.log(greet("world"));\n5\t}' } },
          ],
          report: "The entry point is `main()` in `src/index.ts`; it prints a greeting.",
        },
      },
      { tool: { id: toolId(), name: "Read", input: { file_path: "README.md" }, output: "1\t# demo\n2\tA tiny demo repository." } },
    ],
    report: "It's a tiny demo: a README, a package.json and `src/index.ts`, whose `main()` prints a greeting.",
  };
}

function testsAgent(broken = false): AgentScript {
  return {
    ...(broken ? { failure: "The test runner crashed: Cannot find module 'node:test'." } : {}),
    id: toolId(),
    type: "general-purpose",
    description: "Check the test setup",
    prompt: "Find out how the tests are run here and whether they pass. Don't change any files.",
    background: true,
    pace: 3,
    steps: [
      { text: "Let me look for a test script first.", tool: { id: toolId(), name: "Read", input: { file_path: "package.json" }, output: '1\t{\n2\t  "scripts": { "test": "node --test" }\n3\t}' } },
      { text: "It uses Node's built-in runner. Running it:", tool: { id: toolId(), name: "Bash", input: { command: "npm test", description: "Run the test suite" }, output: "# tests 3\n# pass 3\n# fail 0" } },
      { tool: { id: toolId(), name: "Grep", input: { pattern: "test\\(", path: "src" }, output: "src/greet.test.ts:4:test(\"greets\", () => {\nsrc/greet.test.ts:8:test(\"trims\", () => {\nsrc/greet.test.ts:12:test(\"empty\", () => {" } },
    ],
    report: "Tests run with `npm test` (Node's built-in runner, 3 tests in `src/greet.test.ts`), and all of them pass.",
    deniedReport: "Tests run with `npm test`, but I couldn't run them: the command was denied.",
  };
}

/** An Agent call's output once the agent is done, like Claude Code's `tool_use_result`. */
function completedOutput(outcome: AgentOutcome): Record<string, unknown> {
  return {
    status: "completed",
    agentId: outcome.agentId,
    content: [{ type: "text", text: outcome.text }],
    totalTokens: outcome.usage.total_tokens,
    totalToolUseCount: outcome.usage.tool_uses,
    totalDurationMs: outcome.usage.duration_ms,
  };
}

/** Resolves with `work`, or rejects once `signal` aborts. */
function unlessAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    work.then(resolve, reject);
  });
}

/** Resolves after `ms`, or rejects once `signal` aborts. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))), { once: true });
  });
}

/**
 * The uuids of the user messages each fake session has started on, by session id: the fake's
 * session transcripts. Kept in memory, and in `transcriptFile` too once the sandbox sets one, so a
 * restarted sandbox can resume a fake session.
 */
const transcripts = new Map<string, string[]>();
let transcriptFile: string | null = null;

function recordTranscript(sessionId: string, uuids: string[]): void {
  transcripts.set(sessionId, [...(transcripts.get(sessionId) ?? []), ...uuids]);
  if (transcriptFile) writeFileSync(transcriptFile, JSON.stringify(Object.fromEntries(transcripts)));
}

/** Reads a fake session's transcript, like readClaudeTranscript in src/main/claude/runner.ts does a real one's. */
export async function readFakeTranscript(thread: { sessionId: string | null }): Promise<Transcript> {
  return { received: new Set((thread.sessionId && transcripts.get(thread.sessionId)) || []), compactedAt: null };
}

/** Copies a fake session, as forkSessionAt does a real one. */
export async function forkFakeSession(): Promise<string> {
  const id = randomUUID();
  recordTranscript(id, []);
  return id;
}

/** Keeps the fake sessions' transcripts in this file, loading what's there. */
export function useFakeTranscriptFile(file: string): void {
  transcriptFile = file;
  if (!existsSync(file)) return;
  for (const [id, uuids] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, string[]>)) transcripts.set(id, uuids);
}

/** The fake agent's PR triggers: what each runs, and for merging and closing, what it does to the thread's PR in the fake GitHub. */
const PR_TRIGGERS = {
  openpr: { command: (branch: string) => `git push -u origin ${branch} && gh pr create --fill`, description: "Open a PR" },
  mergepr: { command: () => "gh pr merge --squash", description: "Merge the PR", state: "merged", done: "Squashed and merged" },
  closepr: { command: () => "gh pr close", description: "Close the PR", state: "closed", done: "Closed" },
} as const;

/** A commit after `head`, for checks that ran again on a new push. */
const nextCommit = (head: string | null) => `c${Number(head?.slice(1) || 0) + 1}`;

/** The fake agent's CI and review triggers: what each does to the thread's open PR in the fake GitHub. */
const CI_TRIGGERS: Record<"redci" | "greenci" | "changesreq" | "approvepr" | "conflictpr" | "resolvepr" | "stackpr", { say: string; change: (s: PrStatus, number: number) => Partial<PrStatus> }> = {
  redci: {
    say: "a new push failed the `test` and `lint` checks",
    change: (s) => ({
      head: nextCommit(s.head),
      checks: "failing",
      running: 0,
      failed: [
        { name: "test", url: "https://github.com/octo/demo/actions/runs/1/job/2", summary: "2 tests failed" },
        { name: "lint", url: null, summary: null },
      ],
    }),
  },
  greenci: { say: "a new push passed every check", change: (s) => ({ head: nextCommit(s.head), checks: "passing", failed: [], running: 0 }) },
  changesreq: { say: "a reviewer requested changes, with two comments", change: (s) => ({ review: "changes-requested", unresolved: s.unresolved + 2 }) },
  approvepr: { say: "a reviewer approved, resolving every comment", change: () => ({ review: "approved", unresolved: 0 }) },
  conflictpr: { say: "the base branch moved on and now conflicts with it", change: () => ({ conflicts: true }) },
  resolvepr: { say: "a new push resolved its conflicts with the base branch", change: (s) => ({ head: nextCommit(s.head), conflicts: false }) },
  stackpr: { say: "the PR opened just before it is now the one below it", change: (_, number) => ({ below: number - 1, into: "lower" }) },
};

/**
 * The fake agent's triggers for activity by other people in the fake repository, which the assistant
 * hears about when its updates watch the demo project: what each does, and says it did.
 */
const OUTSIDE_TRIGGERS: Record<"mainred" | "maingreen" | "newissue" | "assignissue" | "newpr" | "reviewme" | "pushreview", (github: FakeGitHub) => string> = {
  mainred: (github) => {
    const oid = nextCommit(github.getBranch(github.repo)?.oid ?? null);
    github.setBranch(github.repo, { branch: "main", oid, checks: "failing", running: 0, failed: [{ name: "test", url: null, summary: "3 tests failed" }, { name: "build", url: null, summary: null }] });
    return `a push to main failed the \`test\` and \`build\` checks`;
  },
  maingreen: (github) => {
    github.setBranch(github.repo, { branch: "main", oid: nextCommit(github.getBranch(github.repo)?.oid ?? null), checks: "passing", running: 0, failed: [] });
    return "a push to main passed every check";
  },
  newissue: (github) => {
    const number = github.nextNumber(github.repo);
    github.put(github.repo, { kind: "github-issue", number, title: "Importer crashes on empty files", state: "open", author: "alice" });
    return `@alice opened issue ${github.repo}#${number}`;
  },
  assignissue: (github) => {
    const number = github.nextNumber(github.repo);
    github.put(github.repo, { kind: "github-issue", number, title: "Document the export format", state: "open", author: "carol", assigned: true });
    return `@carol opened issue ${github.repo}#${number} and assigned it to you`;
  },
  newpr: (github) => {
    const number = github.nextNumber(github.repo);
    github.put(github.repo, { kind: "github-pr", number, title: "Add CSV export", state: "open", author: "bob", status: { head: "c1", checks: "pending", failed: [], running: 1, review: "review-required", unresolved: 0, conflicts: false } });
    return `@bob opened PR ${github.repo}#${number}`;
  },
  reviewme: (github) => {
    const number = github.nextNumber(github.repo);
    github.put(github.repo, { kind: "github-pr", number, title: "Cache parsed manifests", state: "open", author: "dana", reviewRequested: true, status: { head: "c1", checks: "passing", failed: [], running: 0, review: "review-required", unresolved: 0, conflicts: false } });
    return `@dana opened PR ${github.repo}#${number} and asked you to review it`;
  },
  pushreview: (github) => {
    const pr = [...Array(github.nextNumber(github.repo)).keys()].reverse().map((n) => github.get(github.repo, n)).find((i) => i?.reviewRequested && i.state === "open");
    if (!pr) return `nothing happened: send "reviewme" first, for a PR you're asked to review`;
    github.change(github.repo, pr.number, { status: { ...pr.status!, head: nextCommit(pr.status?.head ?? null) } });
    return `@${pr.author} pushed new commits to PR ${github.repo}#${pr.number}`;
  },
};

/** What a PR trigger's command printed, and the PR it merged or closed. */
type PrOutcome = { text: string; failed: boolean; changed?: FakeItem };

/** A tool result's content: plain text, or content blocks as MCP tools return. */
type ToolOutput = string | Record<string, unknown>[];

/** The fake account's plan usage, shared by every fake session like a real account's is. */
interface FakeWindow {
  used: number;
  perTurn: number;
  resetsAt: number;
  periodSeconds: number;
}
const fakeUsage = { fiveHour: {} as FakeWindow, weekly: {} as FakeWindow };

/** Puts the fake account's usage back where it starts: 42% of the 5-hour limit halfway through it (in reserve, and over pace after three turns), 15% of the weekly one. */
export function resetFakeUsage(): void {
  const now = Date.now() / 1000;
  fakeUsage.fiveHour = { used: 0.42, perTurn: 0.04, resetsAt: now + 2.5 * 3600, periodSeconds: 5 * 3600 };
  fakeUsage.weekly = { used: 0.15, perTurn: 0.01, resetsAt: now + 3.2 * 86400, periodSeconds: 7 * 86400 };
}
/** Sets how much of the fake account's limits the next turn reports as used, after its step (for tests). */
export function setFakeUsage(used: { fiveHour?: number; weekly?: number }): void {
  if (used.fiveHour !== undefined) fakeUsage.fiveHour.used = used.fiveHour - fakeUsage.fiveHour.perTurn;
  if (used.weekly !== undefined) fakeUsage.weekly.used = used.weekly - fakeUsage.weekly.perTurn;
}
resetFakeUsage();

/** A long, markdown-heavy reply for checking rendering and scrolling. */
const LONG_REPLY = [
  "## Plan",
  "I looked through the repository. Here's what I'd change, in order:",
  "1. **Extract the parser** into `src/parse.ts` so it can be tested on its own.",
  "2. Replace the hand-rolled retry loop with a small `withRetry()` helper.",
  "3. Add tests for the edge cases below.",
  "",
  "### Edge cases",
  "- Empty input returns an empty list rather than throwing.",
  "- Inputs over 1 MB are streamed instead of buffered.",
  "- Windows line endings (`\\r\\n`) are normalized first.",
  "",
  "```ts",
  "export async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {",
  "  for (let i = 1; ; i++) {",
  "    try {",
  "      return await fn();",
  "    } catch (err) {",
  "      if (i >= attempts) throw err;",
  "      await new Promise((r) => setTimeout(r, 2 ** i * 100));",
  "    }",
  "  }",
  "}",
  "```",
  "",
  "| File | Change | Risk |",
  "| --- | --- | --- |",
  "| `src/parse.ts` | New module | Low |",
  "| `src/client.ts` | Uses `withRetry()` | Medium |",
  "",
  "> The retry change alters timing under load, so it's worth a quick look before merging.",
  "",
  ...Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: filler text for checking scrolling and wrapping. `.repeat(4) + "\n"),
].join("\n");

/** Five parts like LONG_REPLY, each with its own code block and table, for a long stream. */
const ESSAY_REPLY = Array.from({ length: 5 }, (_, i) => LONG_REPLY.replace("## Plan", `## Part ${i + 1}`)).join("\n\n");

const LOCAL_NOTES = `# Review notes

Drafted while checking the **sandbox** build.

## Findings

- [x] Links open in a preview
- [ ] Hidden files stay blocked

| File | Status |
| --- | --- |
| \`notes.md\` | formatted |
| \`data.json\` | plain text |

\`\`\`ts
export const ok = true;
\`\`\`
`;

/** Writes files to link to into the worktree (only one nimis made), and a reply linking them. */
function localFilesReply(worktree: string | null): string {
  if (!worktree) return "localfiles needs a worktree thread: its files are written there.";
  writeFileSync(join(worktree, "notes.md"), LOCAL_NOTES);
  writeFileSync(join(worktree, "data.json"), JSON.stringify({ name: "demo", checks: ["typecheck", "test"], passing: true }, null, 2) + "\n");
  writeFileSync(join(worktree, ".env"), "API_KEY=not-a-real-key\n");
  mkdirSync(join(worktree, ".github"), { recursive: true });
  writeFileSync(join(worktree, ".github", "notes.md"), "Hidden notes\n");
  // Links name real paths, as an agent's would (the sandbox's folder may sit behind /tmp's symlink).
  const real = realpathSync(worktree);
  const url = (name: string) => pathToFileURL(join(real, name)).href;
  return [
    "I wrote up what I found:",
    "",
    `- [Review notes](${url("notes.md")}) (Markdown)`,
    `- [data.json](${url("data.json")})`,
    `- [The README](${url("README.md")})`,
    `- [Hidden notes](${url(".github/notes.md")}), refused: it's in a hidden folder`,
    `- [Old draft](${url("gone.md")}), which doesn't exist`,
    `- [The environment file](${url(".env")}), which doesn't even offer a preview`,
  ].join("\n");
}
