import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { EffortLevel, PermissionMode, Thread } from "@shared/types";
import type { NimisToolResult } from "../main/mcp";
import { RESUME_NUDGE, type Transcript } from "../main/resume";
import type { AgentRunner, RunnerHooks } from "../main/runner";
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
  /** The fake GitHub the "openpr", "mergepr" and "closepr" triggers work in. Without one, they fail. */
  github?: FakeGitHub;
}

/**
 * A scripted stand-in for a Claude Code session, so the UI can be exercised in a browser
 * without spending tokens. What it does depends on words in each message:
 *
 * - "tools"    calls Bash and Edit in one message (each needs approval in "Ask before tools" mode)
 * - "tool"     calls Bash; in "Ask before tools" mode this raises an approval request
 * - "agent"    runs two subagents (Task) side by side for a few seconds, reporting them as tasks like
 *              Claude Code does; their own messages must stay out of the main timeline
 * - "background" (with "agent") moves one of them to the background mid-run (as Ctrl+B does), so it outlives
 *              the turn by a few seconds; when it ends, the session runs a turn of its own to report it, as
 *              Claude Code does with a task notification
 * - "slow"     takes about 8 seconds, so Stop can be tested
 * - "fail"     ends the turn with an error result
 * - "apierror" ends the turn with an API error (subtype "success" with is_error, like a rate limit)
 * - "crash"    ends the whole session with an error, like a CLI that dies
 * - "long"     streams a long markdown reply, to test streaming and scrolling
 * - "link"     reviews PR octo/demo#12 (`gh pr view`), has a subagent view octo/other#99 (which must
 *              not be linked), opens PR octo/demo#13 (`gh pr create`) and reads Jira ticket DEMO-7
 *              on acme.atlassian.net through the Atlassian MCP, each a tool call needing approval
 *              in "Ask before tools" mode
 * - "mcp"      calls nimis's own MCP tools through the same handlers a real session's MCP server
 *              uses: links octo/demo#21 to the thread as "reviewing" (`mcp__nimis__link`), then
 *              lists the threads (`mcp__nimis__list_threads`), each needing approval in "Ask
 *              before tools" mode
 * - "openpr"   opens a PR from the thread's branch with `gh pr create`, in the fake GitHub
 * - "mergepr"  merges the thread's open PR with `gh pr merge` (no number: the branch's PR), in the
 *              fake GitHub, then reads it back with `gh pr view <n>`, which shows nimis it's merged;
 *              nimis settles the thread after the turn if all its PRs are done
 * - "closepr"  closes the thread's open PR with `gh pr close`, the same way
 * - "quiet"    moves no usage limit by a whole point, so no usage report is sent (on a plan, every
 *              other completed turn moves the 5-hour limit 4 points and the weekly one 1 point)
 * - nimis's resume note (after a restart) calls Bash again, like "tool"
 * - anything else gets a short echo reply
 *
 * Like the real SDK, each result lists the uuids of the messages it answered, and messages queued
 * while a turn runs are answered together by the next turn, except ones sent with priority "next"
 * (steering), which the running turn takes in before it finishes and answers too. Permission modes behave like Claude
 * Code's: "Ask before tools" asks for every tool, "Accept edits" asks for everything but file edits,
 * and the other modes don't ask.
 */
export class FakeRunner implements AgentRunner {
  private sessionId: string;
  private mode: PermissionMode;
  /** The level the fake was told to use; it doesn't change what the fake does. */
  effort: EffortLevel;
  private queue: { text: string; uuid: string; priority?: "next" }[] = [];
  private busy = false;
  private cancelTurn: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private totalCost = 0;
  private timeScale: number;
  private plan: boolean;
  private reportsTurnCost: boolean;
  private github: FakeGitHub | undefined;
  private branch: string;

  constructor(
    thread: Thread,
    private hooks: RunnerHooks,
    options: FakeRunnerOptions = {},
  ) {
    this.sessionId = thread.sessionId ?? randomUUID();
    this.mode = thread.permissionMode;
    this.effort = thread.effort;
    this.timeScale = options.timeScale ?? 1;
    this.plan = options.plan ?? true;
    this.reportsTurnCost = options.turnCost ?? true;
    this.github = options.github;
    this.branch = thread.branch ?? "main";
  }

  send(text: string, uuid: string, priority?: "next"): void {
    this.queue.push({ text, uuid, priority });
    void this.drain();
  }

  async interrupt(): Promise<void> {
    this.cancelTurn?.();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    this.effort = effort;
  }

  private exited?: Promise<void>;

  stop(): Promise<void> {
    if (this.exited) return this.exited;
    this.stopped = true;
    this.cancelTurn?.();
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
      await this.turn(batch);
    }
    this.busy = false;
  }

  private needsApproval(tool: string): boolean {
    if (this.mode === "default") return true;
    if (this.mode === "acceptEdits") return !["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool);
    return false;
  }

  private emit(message: Record<string, unknown>): void {
    if (!this.stopped) this.hooks.onMessage({ uuid: randomUUID(), session_id: this.sessionId, ...message } as unknown as SDKMessage);
  }

  private assistant(content: Record<string, unknown>[], parentToolUseId: string | null = null): void {
    this.emit({ type: "assistant", parent_tool_use_id: parentToolUseId, message: { role: "assistant", content } });
  }

  /** Reports plan usage like a claude.ai login does, climbing a little with every turn. */
  private reportUsage(): void {
    const now = Date.now() / 1000;
    const window = (w: FakeWindow) => {
      // A full window starts a new period, like a real one resetting.
      if (w.used + w.perTurn > 1 || w.resetsAt <= now) Object.assign(w, { used: 0, resetsAt: now + w.periodSeconds });
      w.used += w.perTurn;
      return { utilization: w.used, resetsAt: w.resetsAt, status: "allowed" };
    };
    this.emit({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: window(fakeUsage.fiveHour), seven_day: window(fakeUsage.weekly) } },
    });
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

  private toolResult(toolUseId: string, content: ToolOutput, isError: boolean, parentToolUseId: string | null = null): void {
    this.emit({
      type: "user",
      parent_tool_use_id: parentToolUseId,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError, content }] },
    });
  }

  /**
   * A turn the session starts by itself, answering no message (Claude Code does this for a background
   * task's notification), so its result lists no message uuids. Waits for a running turn to end first.
   */
  private async ownTurn(text: string): Promise<void> {
    while (this.busy && !this.stopped) await new Promise((r) => setTimeout(r, 50 * this.timeScale));
    if (this.stopped) return;
    this.busy = true;
    const startedAt = Date.now();
    const abort = new AbortController();
    this.cancelTurn = () => abort.abort();
    const wait = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms * this.timeScale);
        abort.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("interrupted"))), { once: true });
      });
    const result = (fields: Record<string, unknown>) =>
      this.emit({ type: "result", duration_ms: Date.now() - startedAt, num_turns: 1, total_cost_usd: this.totalCost, ...fields });
    try {
      await wait(300);
      this.assistant([{ type: "text", text }]);
      await wait(300);
      result({ subtype: "success", is_error: false, result: text });
    } catch {
      // Stopped, like a turn the user started.
      result({ subtype: "error_during_execution", is_error: true });
    } finally {
      this.cancelTurn = null;
      this.busy = false;
    }
    void this.drain();
  }

  private async turn(batch: { text: string; uuid: string }[]): Promise<void> {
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
    const lower = text.toLowerCase();
    let steps = 1;
    const costBefore = this.totalCost;
    const result = (fields: Record<string, unknown>) => {
      this.emit({
        type: "result",
        duration_ms: Date.now() - startedAt,
        num_turns: steps,
        total_cost_usd: this.totalCost,
        ...(this.reportsTurnCost ? { model_usage_since_last_result: { "fake-agent": { costUSD: this.totalCost - costBefore } } } : {}),
        user_message_uuid: uuids.at(-1),
        user_message_uuids: uuids,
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
      output: ToolOutput | (() => Promise<NimisToolResult>),
    ): Promise<boolean> => {
      let allowed = true;
      let denial = "";
      if (this.needsApproval(name)) {
        const decision = await this.hooks.requestApproval(name, input, id, "Fake agent asks for every tool call in this mode.", abort.signal);
        allowed = decision.behavior === "allow";
        if (decision.behavior === "deny") denial = decision.message;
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

      const prTrigger = (Object.keys(PR_TRIGGERS) as (keyof typeof PR_TRIGGERS)[]).find((w) => lower.includes(w));
      if (prTrigger) {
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
        const ranEdit = await callTool(edit.id, "Edit", edit.input, "The file README.md has been updated.");
        await wait(300);
        this.assistant([{ type: "text", text: ranBash && ranEdit ? "Done: the README is updated." : "OK, I skipped what you denied." }]);
      } else if (lower.includes("tool") || text.includes(RESUME_NUDGE)) {
        // A resume note picks the cut-off turn back up by running its tool call again, as Claude would.
        steps++;
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        const input = { command: "ls -la", description: "List files in the working directory" };
        this.assistant([{ type: "text", text: "Let me look at the files first." }, { type: "tool_use", id, name: "Bash", input }]);
        const allowed = await callTool(id, "Bash", input, "total 8\ndrwxr-xr-x  4 you  staff  128 .\n-rw-r--r--  1 you  staff   12 README.md");
        await wait(300);
        this.assistant([{ type: "text", text: allowed ? "There's a README.md here and nothing else." : "OK, I won't run that." }]);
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
      } else if (lower.includes("agent")) {
        steps++;
        const background = lower.includes("background");
        const tasks = [
          { id: `toolu_${randomUUID().slice(0, 8)}`, taskId: `task_${randomUUID().slice(0, 8)}`, description: "Survey the repo" },
          { id: `toolu_${randomUUID().slice(0, 8)}`, taskId: `task_${randomUUID().slice(0, 8)}`, description: "Read the README" },
        ];
        this.assistant(tasks.map((t) => ({ type: "tool_use", id: t.id, name: "Task", input: { description: t.description, prompt: "List the files" } })));
        for (const t of tasks) {
          this.emit({ type: "system", subtype: "task_started", task_id: t.taskId, tool_use_id: t.id, description: t.description, task_type: "local_agent", subagent_type: "general-purpose", is_backgrounded: false });
        }
        // The subagents' own traffic carries parent_tool_use_id and belongs to the Task, not the thread.
        await wait(1000);
        if (background) this.emit({ type: "system", subtype: "task_updated", task_id: tasks[1].taskId, patch: { is_backgrounded: true } });
        for (const t of tasks) {
          const childId = `toolu_${randomUUID().slice(0, 8)}`;
          this.assistant([{ type: "text", text: "Subagent: looking around." }, { type: "tool_use", id: childId, name: "Glob", input: { pattern: "*" } }], t.id);
          this.toolResult(childId, "README.md", false, t.id);
        }
        await wait(2000);
        const [foreground, second] = background ? [tasks.slice(0, 1), tasks[1]] : [tasks, null];
        for (const t of foreground) {
          this.emit({ type: "system", subtype: "task_notification", task_id: t.taskId, tool_use_id: t.id, status: "completed", output_file: "", summary: t.description });
          this.toolResult(t.id, "The repo has a README and nothing else.", false);
        }
        if (second) {
          this.toolResult(second.id, "Async agent launched successfully; it is running in the background.", false);
          // Ends a few seconds after the turn, unless the session stops first, and reports in a turn of its own.
          setTimeout(() => {
            // Its own traffic goes on after the turn; it isn't a turn of the session's.
            this.assistant([{ type: "text", text: "Subagent: still reading." }], second.id);
            this.emit({ type: "system", subtype: "task_notification", task_id: second.taskId, tool_use_id: second.id, status: "completed", output_file: "", summary: second.description });
            void this.ownTurn("The background subagent finished: the README is the only file.");
          }, 4000 * this.timeScale);
        }
        this.assistant([{ type: "text", text: second ? "One subagent found only a README; the other is still looking." : "The subagents found only a README." }]);
      } else if (lower.includes("long")) {
        // Stream it in chunks like the real SDK's partial messages, then send the finished block.
        this.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
        for (let i = 0; i < LONG_REPLY.length; i += 24) {
          await wait(30);
          const chunk = LONG_REPLY.slice(i, i + 24);
          this.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } } });
        }
        this.assistant([{ type: "text", text: LONG_REPLY }]);
      } else if (!lower.includes("fail") && !lower.includes("apierror")) {
        this.assistant([{ type: "text", text: `You said: ${text}` }]);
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
      if (this.plan && !lower.includes("quiet")) this.reportUsage();
      if (lower.includes("apierror")) {
        this.assistant([{ type: "text", text: "API Error: 529 Overloaded" }]);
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

/** Reads a fake session's transcript, like readTranscript in src/main/runner.ts does a real one's. */
export async function readFakeTranscript(sessionId: string): Promise<Transcript> {
  return { received: new Set(transcripts.get(sessionId) ?? []), compactedAt: null };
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
