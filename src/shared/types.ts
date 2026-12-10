// Types shared by the main process, the preload bridge and the renderer.

export type PermissionMode = "default" | "acceptEdits" | "auto" | "plan" | "bypassPermissions";

export const PERMISSION_MODES: { value: PermissionMode; label: string }[] = [
  { value: "default", label: "Ask before tools" },
  { value: "acceptEdits", label: "Accept edits" },
  { value: "auto", label: "Auto (classifier)" },
  { value: "plan", label: "Plan only" },
  { value: "bypassPermissions", label: "Bypass permissions" },
];

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/** How much Claude thinks before answering. A model without a level runs at the nearest one it has. */
export const EFFORT_LEVELS: { value: EffortLevel; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

export function effortLabel(level: EffortLevel): string {
  return EFFORT_LEVELS.find((e) => e.value === level)?.label ?? level;
}

/** The latest model in each Claude family. */
export const MODELS: { value: string; label: string }[] = [
  { value: "claude-fable-5-2", label: "Fable 5.2" },
  { value: "claude-opus-5-5", label: "Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { value: "claude-haiku-5-5", label: "Haiku 5.5" },
];

/** A readable name for a model id, falling back to the id itself. */
export function modelLabel(id: string): string {
  return MODELS.find((m) => m.value === id)?.label ?? id;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  /** Shell script run in every new worktree, with the worktree as its working directory. */
  setupScript: string;
  /** Place in the sidebar, ascending. */
  position: number;
  createdAt: number;
}

export type ThreadStatus = "creating" | "setting-up" | "idle" | "running" | "awaiting-approval" | "error";

export type Workspace = "worktree" | "local";

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  status: ThreadStatus;
  /** What the user chose; a "worktree" thread must never run outside its worktree. */
  workspace: Workspace;
  /** Absolute path the Claude Code session runs in: the worktree, or the project root. */
  cwd: string;
  /** Set when the thread owns a git worktree. */
  worktreePath: string | null;
  branch: string | null;
  sessionId: string | null;
  model: string | null;
  permissionMode: PermissionMode;
  effort: EffortLevel;
  costUsd: number;
  error: string | null;
  /** Place among its project's threads in the sidebar, ascending. */
  position: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * One entry in a thread's timeline. `sdk` entries hold a raw Agent SDK message;
 * the others are produced by nimis itself.
 */
export type ThreadEvent =
  | { kind: "user"; text: string }
  | { kind: "sdk"; message: unknown }
  | { kind: "setup"; stream: "stdout" | "stderr" | "info"; text: string }
  /** `during: "setup"` marks a failure to create or set up the worktree (or setup cut short by a quit). */
  | { kind: "error"; text: string; during?: "setup" }
  /** The user denied this tool call (with or without a reason). */
  | { kind: "denied"; toolUseId: string }
  /** The user stopped the turn; the turn's result that follows is not a failure. */
  | { kind: "interrupted" }
  /**
   * Plan usage as the turn whose result follows it ended. Only for claude.ai plans, not API keys.
   * `shares` estimates how much of each window's limit the turn itself used, by window id, for
   * the windows nimis has learned enough about (see src/main/usage.ts).
   */
  | { kind: "usage"; usage: PlanUsage; shares?: Record<string, number> };

export interface StoredEvent {
  seq: number;
  threadId: string;
  at: number;
  event: ThreadEvent;
}

export interface ApprovalRequest {
  id: string;
  threadId: string;
  /** The tool_use block this approval is for, so the UI can show it on that tool call. */
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  reason?: string;
}

export interface Settings {
  /** Prefix for branches nimis creates, e.g. "nimis/" or "yourname/". */
  branchPrefix: string;
  /** Directory that holds per-project worktree folders. */
  worktreesDir: string;
  defaultModel: string;
  defaultPermissionMode: PermissionMode;
  defaultEffort: EffortLevel;
}

export interface CreateThreadInput {
  projectId: string;
  prompt: string;
  title?: string;
  /** "worktree" creates a new branch and worktree; "local" runs in the project root. */
  workspace: Workspace;
  model?: string;
  permissionMode?: PermissionMode;
  effort?: EffortLevel;
}

/** One of a claude.ai plan's usage limits, such as the 5-hour or the weekly one. */
export interface UsageWindow {
  /** Claude Code's name for the window: "five_hour", "seven_day", "seven_day_opus" and so on. */
  id: string;
  /** How much of the limit is used, from 0 to 1. */
  utilization: number;
  /** When the window resets, in milliseconds since the epoch. */
  resetsAt: number | null;
  /** "rejected" once the limit is reached. */
  status: string;
}

/** The plan's usage limits as last reported by any session. Account-wide, not per thread. */
export interface PlanUsage {
  windows: UsageWindow[];
  /** When Claude Code reported it. */
  at: number;
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly Opus",
  seven_day_sonnet: "Weekly Sonnet",
  seven_day_overage_included: "Weekly",
  overage: "Extra usage",
};

export function usageWindowLabel(id: string): string {
  const label = WINDOW_LABELS[id] ?? id.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** A utilization (0 to 1) as a whole percentage, e.g. "42%"; a little above none reads "<1%". */
export function formatPercent(utilization: number): string {
  if (utilization > 0 && utilization < 0.005) return "<1%";
  return `${Math.round(utilization * 100)}%`;
}

/** An estimated share of a limit (0 to 1) as a percentage to one decimal, e.g. "~0.6%". */
export function formatShare(share: number): string {
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  return `~${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

/** The window closest to its limit, which is the one that will stop work first. */
export function tightestWindow(usage: PlanUsage | null | undefined): UsageWindow | null {
  if (!usage?.windows.length) return null;
  return usage.windows.reduce((a, b) => (b.utilization > a.utilization ? b : a));
}

/** Pushed from main to renderer. */
export type BackendEvent =
  | { type: "thread-updated"; thread: Thread }
  | { type: "thread-deleted"; threadId: string }
  | { type: "thread-event"; event: StoredEvent }
  /** Text Claude is writing right now (not persisted); null once the finished message arrives. */
  | { type: "thread-partial"; threadId: string; text: string | null }
  | { type: "approval-requested"; request: ApprovalRequest }
  | { type: "approval-resolved"; id: string; threadId: string }
  | { type: "projects-changed" }
  | { type: "usage-updated"; usage: PlanUsage };

/** The API the preload script exposes to the renderer as `window.nimis`. */
export interface NimisApi {
  listProjects(): Promise<Project[]>;
  addProject(): Promise<Project | null>;
  updateProject(id: string, patch: Partial<Pick<Project, "name" | "setupScript">>): Promise<Project>;
  removeProject(id: string): Promise<void>;
  /** Puts the projects in the sidebar in this order. */
  reorderProjects(ids: string[]): Promise<void>;

  listThreads(projectId?: string): Promise<Thread[]>;
  /** Puts one project's threads in the sidebar in this order. */
  reorderThreads(projectId: string, ids: string[]): Promise<void>;
  createThread(input: CreateThreadInput): Promise<Thread>;
  sendMessage(threadId: string, text: string): Promise<void>;
  interruptThread(threadId: string): Promise<void>;
  setPermissionMode(threadId: string, mode: PermissionMode): Promise<void>;
  /** Takes effect from the session's next request, including mid-turn. */
  setEffort(threadId: string, effort: EffortLevel): Promise<void>;
  renameThread(threadId: string, title: string): Promise<void>;
  /** Resolves with the branch it kept, if removing the worktree left a branch with unmerged commits. */
  deleteThread(threadId: string, removeWorktree: boolean): Promise<{ keptBranch: string | null }>;
  getEvents(threadId: string): Promise<StoredEvent[]>;
  pendingApprovals(): Promise<ApprovalRequest[]>;
  resolveApproval(id: string, allow: boolean, message?: string): Promise<void>;
  openPath(path: string): Promise<void>;

  /** The plan's usage limits as last reported, or null before any session has reported them. */
  getUsage(): Promise<PlanUsage | null>;

  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;

  onEvent(listener: (event: BackendEvent) => void): () => void;
}

/**
 * Whether an Agent SDK result message means the turn failed. An API error (rate limit, overload,
 * billing) ends a turn as subtype "success" with `is_error` set.
 */
export function resultFailed(result: { subtype?: unknown; is_error?: unknown }): boolean {
  return result.subtype !== "success" || result.is_error === true;
}

/** Why a failed turn failed, in words: "API error: …" or e.g. "error during execution". */
export function resultFailure(result: { subtype?: unknown; result?: unknown }): string {
  if (result.subtype === "success") return `API error${typeof result.result === "string" && result.result ? `: ${result.result.replace(/^API Error:\s*/i, "")}` : ""}`;
  return String(result.subtype).replaceAll("_", " ");
}

/** A thread whose session is working on a turn (including waiting for an approval). */
export function isBusy(status: ThreadStatus): boolean {
  return status === "running" || status === "awaiting-approval";
}

/** A worktree thread whose worktree is still being created or set up. */
export function isSettingUp(status: ThreadStatus): boolean {
  return status === "creating" || status === "setting-up";
}

/** Environment variables a project's setup script receives. */
export const SETUP_ENV = ["NIMIS_PROJECT_ROOT", "NIMIS_WORKTREE_PATH", "NIMIS_BRANCH", "NIMIS_THREAD_ID"] as const;
export type SetupEnv = Record<(typeof SETUP_ENV)[number], string>;
