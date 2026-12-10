import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  ApprovalRequest,
  BackendEvent,
  CreateThreadInput,
  PermissionMode,
  Project,
  Settings,
  StoredEvent,
  Thread,
  ThreadEvent,
} from "@shared/types";
import type { Store } from "./db";
import { addWorktree, isGitRepo, removeWorktree, resolveBaseRef, runSetupScript, slugify } from "./git";
import { type AgentRunner, type RunnerFactory, ThreadRunner } from "./runner";

export const DEFAULT_SETTINGS: Settings = {
  branchPrefix: "nimis/",
  worktreesDir: join(homedir(), ".nimis", "worktrees"),
  defaultModel: "",
  defaultPermissionMode: "default",
};

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (result: PermissionResult) => void;
}

export class Backend {
  private runners = new Map<string, AgentRunner>();
  private approvals = new Map<string, PendingApproval>();
  /** Text of the content block each thread is currently streaming. */
  private partials = new Map<string, string>();
  /** Threads whose current turn the user stopped; their error result is expected, not a failure. */
  private interrupted = new Set<string>();

  constructor(
    private store: Store,
    private emit: (event: BackendEvent) => void,
    private createRunner: RunnerFactory = (thread, hooks) => new ThreadRunner(thread, hooks),
  ) {
    // Sessions don't survive an app restart; anything mid-flight is now idle and resumes on the next message.
    for (const t of store.listThreads()) {
      if (t.status === "running" || t.status === "awaiting-approval") store.updateThread(t.id, { status: "idle" });
      if (t.status === "creating" || t.status === "setting-up")
        store.updateThread(t.id, { status: "error", error: "nimis quit while this thread was being set up." });
    }
  }

  // Settings

  getSettings(): Settings {
    return this.store.getSettings(DEFAULT_SETTINGS);
  }

  updateSettings(patch: Partial<Settings>): Settings {
    for (const [key, value] of Object.entries(patch)) {
      if (key in DEFAULT_SETTINGS) this.store.setSetting(key, value);
    }
    return this.getSettings();
  }

  // Projects

  listProjects(): Project[] {
    return this.store.listProjects();
  }

  async addProject(path: string): Promise<Project> {
    const existing = this.store.findProjectByPath(path);
    if (existing) return existing;
    if (!(await isGitRepo(path))) throw new Error(`${path} is not a git repository.`);
    const project: Project = { id: randomUUID(), name: basename(path), path, setupScript: "", createdAt: Date.now() };
    this.store.insertProject(project);
    this.emit({ type: "projects-changed" });
    return project;
  }

  updateProject(id: string, patch: Partial<Pick<Project, "name" | "setupScript">>): Project {
    this.store.updateProject(id, patch);
    this.emit({ type: "projects-changed" });
    return this.store.getProject(id)!;
  }

  removeProject(id: string): void {
    for (const t of this.store.listThreads(id)) this.stopRunner(t.id);
    this.store.deleteProject(id);
    this.emit({ type: "projects-changed" });
  }

  // Threads

  listThreads(projectId?: string): Thread[] {
    return this.store.listThreads(projectId);
  }

  getEvents(threadId: string): StoredEvent[] {
    return this.store.listEvents(threadId);
  }

  async createThread(input: CreateThreadInput): Promise<Thread> {
    const project = this.store.getProject(input.projectId);
    if (!project) throw new Error("Unknown project.");
    const settings = this.getSettings();
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("A thread needs a first message.");

    const now = Date.now();
    const id = randomUUID();
    const title = input.title?.trim() || prompt.split("\n")[0].slice(0, 80);
    const thread: Thread = {
      id,
      projectId: project.id,
      title,
      status: input.workspace === "worktree" ? "creating" : "idle",
      cwd: project.path,
      worktreePath: null,
      branch: null,
      sessionId: null,
      model: input.model || settings.defaultModel || null,
      permissionMode: input.permissionMode ?? settings.defaultPermissionMode,
      costUsd: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertThread(thread);
    this.emit({ type: "thread-updated", thread });
    this.appendEvent(id, { kind: "user", text: prompt });

    // Worktree setup can take a while (fetch, install scripts); return now and report progress as events.
    void this.prepareAndStart(thread, project, settings, prompt);
    return thread;
  }

  private async prepareAndStart(thread: Thread, project: Project, settings: Settings, prompt: string): Promise<void> {
    try {
      if (thread.status === "creating") {
        const slug = `${slugify(thread.title)}-${thread.id.slice(0, 6)}`;
        const branch = `${settings.branchPrefix}${slug}`;
        const worktreePath = join(settings.worktreesDir, slugify(project.name), slug);
        this.appendEvent(thread.id, { kind: "setup", stream: "info", text: `Fetching and resolving the base branch…` });
        const base = await resolveBaseRef(project.path);
        this.appendEvent(thread.id, { kind: "setup", stream: "info", text: `Creating worktree ${worktreePath} on ${branch} from ${base}` });
        await addWorktree(project.path, worktreePath, branch, base);
        this.update(thread.id, { worktreePath, branch, cwd: worktreePath, status: "setting-up" });

        if (project.setupScript.trim()) {
          this.appendEvent(thread.id, { kind: "setup", stream: "info", text: "Running setup script…" });
          const code = await runSetupScript(
            project.setupScript,
            worktreePath,
            { NIMIS_PROJECT_ROOT: project.path, NIMIS_WORKTREE_PATH: worktreePath, NIMIS_BRANCH: branch, NIMIS_THREAD_ID: thread.id },
            (stream, text) => this.appendEvent(thread.id, { kind: "setup", stream, text }),
          );
          if (code !== 0) throw new Error(`Setup script exited with code ${code}.`);
          this.appendEvent(thread.id, { kind: "setup", stream: "info", text: "Setup script finished." });
        }
      }
      this.startTurn(thread.id, prompt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.appendEvent(thread.id, { kind: "error", text: message });
      this.update(thread.id, { status: "error", error: message });
    }
  }

  sendMessage(threadId: string, text: string): void {
    const thread = this.mustThread(threadId);
    if (thread.status === "creating" || thread.status === "setting-up") throw new Error("This thread is still being set up.");
    if (thread.status === "error" && !existsSync(thread.cwd)) throw new Error(`The thread's directory ${thread.cwd} no longer exists.`);
    const trimmed = text.trim();
    if (!trimmed) return;
    this.appendEvent(threadId, { kind: "user", text: trimmed });
    this.startTurn(threadId, trimmed);
  }

  private startTurn(threadId: string, text: string): void {
    let runner = this.runners.get(threadId);
    if (!runner) {
      const thread = this.mustThread(threadId);
      runner = this.createRunner(thread, {
        onMessage: (m) => this.onSdkMessage(threadId, m),
        requestApproval: (toolName, input, toolUseId, reason, signal) =>
          this.requestApproval(threadId, toolName, input, toolUseId, reason, signal),
        onExit: (error) => {
          this.runners.delete(threadId);
          this.clearPartial(threadId);
          this.clearApprovals(threadId);
          if (!this.store.getThread(threadId)) return;
          if (error) {
            this.appendEvent(threadId, { kind: "error", text: error.message });
            this.update(threadId, { status: "error", error: error.message });
          } else if (this.mustThread(threadId).status !== "error") {
            this.update(threadId, { status: "idle" });
          }
        },
      });
      this.runners.set(threadId, runner);
    }
    this.update(threadId, { status: "running", error: null });
    runner.send(text);
  }

  private onSdkMessage(threadId: string, message: SDKMessage): void {
    if (message.type === "stream_event") {
      if (!message.parent_tool_use_id) this.onStreamEvent(threadId, message.event);
      return;
    }
    // A finished message replaces whatever was streaming.
    if ((message.type === "assistant" && !message.parent_tool_use_id) || message.type === "result") this.clearPartial(threadId);
    if (message.type === "system" && message.subtype === "init") {
      this.update(threadId, { sessionId: message.session_id, model: message.model });
    }
    if (message.type === "result") {
      const wasInterrupted = this.interrupted.delete(threadId);
      if (wasInterrupted && message.subtype !== "success") this.appendEvent(threadId, { kind: "interrupted" });
      const ok = message.subtype === "success" || wasInterrupted;
      this.update(threadId, {
        status: ok ? "idle" : "error",
        costUsd: message.total_cost_usd,
        error: ok ? null : message.subtype,
      });
    }
    // Keep the transcript to what the UI renders; skip high-frequency status chatter.
    if (message.type === "assistant" || message.type === "user" || message.type === "result" || (message.type === "system" && message.subtype === "init")) {
      this.appendEvent(threadId, { kind: "sdk", message });
    }
  }

  private onStreamEvent(threadId: string, event: Extract<SDKMessage, { type: "stream_event" }>["event"]): void {
    if (event.type === "content_block_start") {
      // Each text block streams separately; tool calls and thinking aren't streamed to the UI.
      if (event.content_block.type === "text") this.partials.set(threadId, "");
      else this.clearPartial(threadId);
    } else if (event.type === "content_block_delta" && event.delta.type === "text_delta" && this.partials.has(threadId)) {
      const text = this.partials.get(threadId)! + event.delta.text;
      this.partials.set(threadId, text);
      this.emit({ type: "thread-partial", threadId, text });
    }
  }

  private clearPartial(threadId: string): void {
    if (this.partials.delete(threadId)) this.emit({ type: "thread-partial", threadId, text: null });
  }

  async interruptThread(threadId: string): Promise<void> {
    const runner = this.runners.get(threadId);
    if (!runner) return;
    this.interrupted.add(threadId);
    await runner.interrupt();
  }

  async setPermissionMode(threadId: string, mode: PermissionMode): Promise<void> {
    this.update(threadId, { permissionMode: mode });
    await this.runners.get(threadId)?.setPermissionMode(mode);
  }

  renameThread(threadId: string, title: string): void {
    if (title.trim()) this.update(threadId, { title: title.trim() });
  }

  async deleteThread(threadId: string, removeWorktreeToo: boolean): Promise<void> {
    const thread = this.mustThread(threadId);
    this.stopRunner(threadId);
    if (removeWorktreeToo && thread.worktreePath) {
      const project = this.store.getProject(thread.projectId);
      if (project && existsSync(thread.worktreePath)) {
        try {
          await removeWorktree(project.path, thread.worktreePath, thread.branch);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`Couldn't remove the worktree (it may have uncommitted changes). The thread was kept.\n${detail}`);
        }
      }
    }
    this.store.deleteThread(threadId);
    this.emit({ type: "thread-deleted", threadId });
  }

  // Approvals

  pendingApprovals(): ApprovalRequest[] {
    return [...this.approvals.values()].map((a) => a.request);
  }

  private requestApproval(
    threadId: string,
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
    reason: string | undefined,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    const request: ApprovalRequest = { id: randomUUID(), threadId, toolUseId, toolName, input, reason };
    return new Promise((resolve) => {
      this.approvals.set(request.id, { request, resolve });
      signal.addEventListener("abort", () => this.resolveApproval(request.id, false, "Cancelled."), { once: true });
      this.update(threadId, { status: "awaiting-approval" });
      this.emit({ type: "approval-requested", request });
    });
  }

  resolveApproval(id: string, allow: boolean, message?: string): void {
    const pending = this.approvals.get(id);
    if (!pending) return;
    this.approvals.delete(id);
    const { threadId, input } = pending.request;
    pending.resolve(allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: message || "The user denied this tool call." });
    this.emit({ type: "approval-resolved", id, threadId });
    const stillWaiting = [...this.approvals.values()].some((a) => a.request.threadId === threadId);
    if (!stillWaiting && this.store.getThread(threadId)?.status === "awaiting-approval") this.update(threadId, { status: "running" });
  }

  private clearApprovals(threadId: string): void {
    for (const [id, a] of this.approvals) {
      if (a.request.threadId === threadId) this.resolveApproval(id, false, "Session ended.");
    }
  }

  // Lifecycle

  shutdown(): void {
    for (const id of [...this.runners.keys()]) this.stopRunner(id);
  }

  private stopRunner(threadId: string): void {
    const runner = this.runners.get(threadId);
    if (!runner) return;
    this.runners.delete(threadId);
    this.clearApprovals(threadId);
    runner.stop();
  }

  private mustThread(id: string): Thread {
    const t = this.store.getThread(id);
    if (!t) throw new Error("Unknown thread.");
    return t;
  }

  private update(id: string, patch: Partial<Thread>): void {
    const thread = this.store.updateThread(id, patch);
    this.emit({ type: "thread-updated", thread });
  }

  private appendEvent(threadId: string, event: ThreadEvent): void {
    this.emit({ type: "thread-event", event: this.store.appendEvent(threadId, event) });
  }
}
