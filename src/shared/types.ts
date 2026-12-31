// Types shared by the main process, the preload bridge and the renderer.

import type { OpenTarget } from "./openIn";
import type { Issue, IssueFilter, IssuePage } from "./issues";
import { parseSenderNote } from "./threadRefs";
import type { AccountCheck, AccountKey, ProviderAccount } from "./accounts";
import { type ModelChoice, type ProviderId, providerLabel } from "./providers";
import type { ScheduleWhen } from "./schedule";
import type { ThemeChoice, ThemeState } from "./theme";
import type { PromptTemplate, TemplateInput } from "./templates";
import type { SideExchange } from "./sideChat";
import type { PrAssignment } from "./workDecision";
import type { MainPerfStats } from "./perf";
import type { WorkerModels } from "./workerModels";

export const PERMISSION_VALUES = ["plan", "auto", "bypassPermissions"] as const;
export type PermissionMode = typeof PERMISSION_VALUES[number];

/** Older devices and saved preferences used two additional modes. */
export function upgradePermissionMode(value: unknown): unknown {
  return value === "default" || value === "acceptEdits" ? "auto" : value;
}

export function parsePermissionMode(value: unknown): PermissionMode {
  const mode = upgradePermissionMode(value);
  const valid = PERMISSION_VALUES.find(v => v === mode);
  if (!valid) throw new Error("Invalid permission mode.");
  return valid;
}

export const PROVIDER_PERMISSION_HELP = "Claude Auto uses a classifier and Plan allows read-only exploration. Codex Auto allows workspace writes and network access, asking on escalation. Codex Plan uses a read-only sandbox with network access and can request approval.";

export const PERMISSION_MODES: { value: PermissionMode; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "plan", label: "Plan" },
  { value: "bypassPermissions", label: "Bypass" },
];

/** What a mode does. It differs by provider, so without one this covers both. */
export function permissionModeDescription(mode: PermissionMode, provider?: ProviderId): string {
  if (mode === "bypassPermissions") {
    if (provider === "codex") return "Full system and network access. Sandbox requests follow Settings.";
    return "Skips normal permission prompts. Risky actions follow Settings." + (provider ? "" : " Codex gets full system and network access.");
  }
  const claude = mode === "plan" ? "Claude can explore in read-only mode." : "Claude uses its classifier to decide which actions need approval.";
  const codex = mode === "plan" ? "Read-only sandbox with network access. Codex can ask to go beyond it."
    : "Workspace writes and network access without asking. Codex asks before escalation.";
  return provider === "claude" ? claude : provider === "codex" ? codex : `${claude} Codex: ${codex}`;
}

/** The modes as menu options, each explained in its tooltip. */
export function permissionModes(provider?: ProviderId): { value: PermissionMode; label: string; description: string }[] {
  return PERMISSION_MODES.map(m => ({ ...m, description: permissionModeDescription(m.value, provider) }));
}

export function permissionModeLabel(mode: PermissionMode): string {
  return PERMISSION_MODES.find(m => m.value === mode)?.label ?? mode;
}

/** Delegation ceiling shared by both providers. Actual tool policies differ. */
const PERMISSION_RANK: Record<PermissionMode, number> = { plan: 0, auto: 1, bypassPermissions: 2 };

/** Whether `mode` allows no more than `limit` does. */
export function permissionWithin(mode: PermissionMode, limit: PermissionMode): boolean {
  return PERMISSION_RANK[mode] <= PERMISSION_RANK[limit];
}

/** The less permissive of two modes. */
export function leastPermissive(a: PermissionMode, b: PermissionMode): PermissionMode {
  return permissionWithin(a, b) ? a : b;
}

export type ComposerAction = "steer" | "queue";
export const COMPOSER_ACTIONS: { value: ComposerAction; label: string }[] = [
  { value: "steer", label: "Steer" },
  { value: "queue", label: "Queue" },
];

export type SuggestedReplies = "off" | "interactive" | "all";
export const SUGGESTED_REPLIES: { value: SuggestedReplies; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "interactive", label: "Interactive threads" },
  { value: "all", label: "All threads" },
];

export type RelaunchPolicy = "never" | "ask" | "approve";
export const RELAUNCH_POLICIES: { value: RelaunchPolicy; label: string }[] = [
  { value: "never", label: "Never" },
  { value: "ask", label: "Ask" },
  { value: "approve", label: "Approve" },
];

/** Claude Code safety checks and sandbox exceptions from either provider in bypass. */
export type BypassAsks = "ask" | "approve" | "reject";

export const BYPASS_ASKS: { value: BypassAsks; label: string }[] = [
  { value: "ask", label: "Ask" },
  { value: "approve", label: "Approve" },
  { value: "reject", label: "Reject" },
];

/**
 * The Whisper model voice input transcribes with (see src/main/speech.ts), or "off". whisper.cpp runs
 * it on this machine; it's downloaded from Hugging Face the first time it's used.
 */
export type VoiceModel = "off" | SpeechModel;

/** A speech model voice input can load: a VoiceModel other than "off". */
export type SpeechModel = "turbo" | "turbo-any" | "base.en";

/** The choices Settings offers for Settings.voiceModel, with their download sizes. */
export const VOICE_MODELS: { value: VoiceModel; label: string }[] = [
  { value: "turbo", label: "Turbo, English (574 MB)" },
  { value: "turbo-any", label: "Turbo, any language (574 MB)" },
  { value: "base.en", label: "Base, English: faster, less accurate (148 MB)" },
  { value: "off", label: "Off" },
];

/** What a recording is for: the thread it's a reply to, or the project a new thread is for. */
export interface SpeechContext {
  threadId?: string;
  projectId?: string;
}

/** Where the speech model is (see src/main/speech.ts). Not persisted. */
export type SpeechState =
  /** Nothing loaded: never used yet, or unloaded after a while unused. */
  | { status: "idle" }
  /** whisper.cpp isn't installed, so there's nothing to run a model with. `error` says how to install it. */
  | { status: "unavailable"; error: string }
  /** Downloading the model, `loaded` of `total` bytes so far. */
  | { status: "downloading"; model: SpeechModel; loaded: number; total: number }
  /** Loading it from disk into memory. */
  | { status: "loading"; model: SpeechModel }
  | { status: "ready"; model: SpeechModel }
  /** It couldn't be downloaded or loaded; the next recording tries again. */
  | { status: "failed"; model: SpeechModel; error: string };

/**
 * A voice Read aloud speaks with: one of Kokoro's English voices (see src/main/readAloud.ts), named as
 * in the model. Each device picks its own, so it's kept in the renderer, not in Settings.
 */
export type ReadAloudVoice = (typeof READ_ALOUD_VOICES)[number]["value"];

/** Kokoro v1.0's English voices, best first by its own grading, with the speaker id each has in the model. */
export const READ_ALOUD_VOICES = [
  { value: "af_heart", label: "Heart (US, female)", sid: 3 },
  { value: "af_bella", label: "Bella (US, female)", sid: 2 },
  { value: "af_nicole", label: "Nicole (US, female, whispery)", sid: 6 },
  { value: "bf_emma", label: "Emma (UK, female)", sid: 21 },
  { value: "am_michael", label: "Michael (US, male)", sid: 16 },
  { value: "am_fenrir", label: "Fenrir (US, male)", sid: 14 },
  { value: "am_puck", label: "Puck (US, male)", sid: 18 },
  { value: "bm_george", label: "George (UK, male)", sid: 26 },
  { value: "bm_fable", label: "Fable (UK, male)", sid: 25 },
  { value: "af_aoede", label: "Aoede (US, female)", sid: 1 },
  { value: "af_kore", label: "Kore (US, female)", sid: 5 },
  { value: "af_sarah", label: "Sarah (US, female)", sid: 9 },
  { value: "af_alloy", label: "Alloy (US, female)", sid: 0 },
  { value: "af_nova", label: "Nova (US, female)", sid: 7 },
  { value: "af_sky", label: "Sky (US, female)", sid: 10 },
  { value: "af_jessica", label: "Jessica (US, female)", sid: 4 },
  { value: "af_river", label: "River (US, female)", sid: 8 },
  { value: "am_echo", label: "Echo (US, male)", sid: 12 },
  { value: "am_eric", label: "Eric (US, male)", sid: 13 },
  { value: "am_liam", label: "Liam (US, male)", sid: 15 },
  { value: "am_onyx", label: "Onyx (US, male)", sid: 17 },
  { value: "am_adam", label: "Adam (US, male)", sid: 11 },
  { value: "bf_isabella", label: "Isabella (UK, female)", sid: 22 },
  { value: "bf_alice", label: "Alice (UK, female)", sid: 20 },
  { value: "bf_lily", label: "Lily (UK, female)", sid: 23 },
  { value: "bm_lewis", label: "Lewis (UK, male)", sid: 27 },
  { value: "bm_daniel", label: "Daniel (UK, male)", sid: 24 },
] as const;

export const DEFAULT_READ_ALOUD_VOICE: ReadAloudVoice = "af_heart";

export function isReadAloudVoice(value: unknown): value is ReadAloudVoice {
  return READ_ALOUD_VOICES.some((v) => v.value === value);
}

/** Where Read aloud's speech model is (see src/main/readAloud.ts). Not persisted. */
export type ReadAloudState =
  /** Nothing loaded: never used yet, or unloaded after a while unused. */
  | { status: "idle" }
  /** Downloading the model, `loaded` of `total` bytes so far. */
  | { status: "downloading"; loaded: number; total: number }
  /** Unpacking it, or loading it into memory. */
  | { status: "loading" }
  | { status: "ready" }
  /** It couldn't be downloaded or loaded; the next use tries again. */
  | { status: "failed"; error: string };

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

export { allModels, modelLabel, modelOptions, PROVIDERS, providerLabel, providerOfModel, type ProviderId } from "./providers";

/** Explicit target, distinct from omission (inherit the caller or use the current selection). */
export const NO_PROJECT = "@no-project";

/** A UI destination only. Never pass its empty path to repository operations. */
export const generalTasks: Project = {
  id: NO_PROJECT, name: "No project", path: "", setupScript: "", position: 0,
  collapsed: false, createdAt: 0, githubRepo: null, assistant: false,
};

export interface Project {
  id: string;
  name: string;
  path: string;
  /** Shell script run in every new worktree, with the worktree as its working directory. */
  setupScript: string;
  /** Place in the sidebar, ascending. */
  position: number;
  /** Whether the sidebar hides this project's threads. */
  collapsed: boolean;
  createdAt: number;
  /**
   * The GitHub repository gh uses for the project ("owner/repo"), or null if it has none or nimis
   * hasn't looked yet. Not stored: the backend looks it up from the project's remotes.
   */
  githubRepo: string | null;
  /** Whether this is the assistant's project: its home folder, holding only the assistant's thread (see Thread.assistant). */
  assistant: boolean;
  defaultAssistant?: boolean;
  /** New threads' settings in this project, each overriding Settings › New threads when set (see newThreadDefaults). */
  defaults?: ProjectDefaults;
  /** Opt in to keeping copies of future local image views with this project's threads. */
  saveCodexImages?: boolean;
}

export type ProjectPatch = Partial<Pick<Project, "name" | "setupScript" | "defaults" | "saveCodexImages">>;

/** A project's own defaults for new threads. A missing key uses the global default. The model also picks the provider. */
export interface ProjectDefaults {
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  workspace?: Workspace;
}

export type ThreadStatus = "creating" | "setting-up" | "idle" | "running" | "awaiting-approval" | "error";

export type Workspace = "worktree" | "local";

export const WORKSPACES: { value: Workspace; label: string }[] = [
  { value: "worktree", label: "Worktree" },
  { value: "local", label: "Local" },
];

export function workspaceLabel(workspace: Workspace): string {
  return WORKSPACES.find((w) => w.value === workspace)?.label ?? workspace;
}

/**
 * A "prompt" title is provisional (from the prompt). An "auto"
 * title was generated by nimis or suggested by an agent. A "user" title is explicitly chosen
 * and nimis never changes it on its own.
 */
export type TitleSource = "prompt" | "auto" | "user";

/**
 * What a thread waits for before it's resumed after a restart: its turn, as they go one at a time, memory
 * pressure to ease, or a while after Nimis stopped unexpectedly.
 */
export type ResumeWait = "turn" | "busy" | "crash";

export interface Thread {
  /**
   * "private" only on threads from before Nimis dropped private ones, which are withheld until the user
   * keeps or deletes them (see NimisApi.listPrivateThreads).
   */
  privacy?: "ordinary" | "private";
  /** Settings sent to the running Codex turn, including acknowledged live changes. Never persisted. */
  activeSettings?: Pick<Thread, "model" | "effort" | "permissionMode">;
  /** A live Claude mode request awaiting acknowledgement. Never persisted. */
  permissionChange?: { from: PermissionMode; to: PermissionMode };
  /** Local TCP ports the thread's commands are listening on now (a dev server, say), lowest first. Never persisted. */
  listeningPorts?: number[];
  /** Why the thread hasn't been picked up yet since Nimis restarted, while it waits for that. Never persisted. */
  resumeWait?: ResumeWait;
  /** What Claude Code suggests the user says next, until the conversation moves on. Never persisted. */
  suggestedReply?: string;
  id: string;
  projectId: string;
  title: string;
  titleSource: TitleSource;
  /** How many user messages the thread had when its title was last generated or checked. */
  titledAtTurn: number;
  status: ThreadStatus;
  /** What the user chose; a "worktree" thread must never run outside its worktree. */
  workspace: Workspace;
  /** Absolute path the Claude Code session runs in: the worktree, or the project root. */
  cwd: string;
  /** Set when the thread owns a git worktree. */
  worktreePath: string | null;
  branch: string | null;
  sessionId: string | null;
  /** The coding agent the thread runs with, fixed when it's created. */
  provider: ProviderId;
  /** The added account it runs on, or absent on the provider's existing sign-in (see threadAccount). It changes only with the provider. */
  account?: AccountKey;
  /** The user picked its account, or whoever started it had to stay on it, so the threads it starts stay on it too. */
  accountPinned?: true;
  model: string | null;
  permissionMode: PermissionMode;
  effort: EffortLevel;
  costUsd: number;
  error: string | null;
  /** Place among its project's threads in the sidebar, ascending. */
  position: number;
  createdAt: number;
  updatedAt: number;
  /** When the user settled the thread (done with it, for now), or null while it's active. */
  settledAt: number | null;
  /** Why automatic cleanup last refused to delete this settled thread, or null. */
  cleanupBlocked: string | null;
  /**
   * When a snoozed thread comes back to its project's threads, or null while it isn't snoozed.
   * A snoozed thread keeps running; it's only out of the way in the sidebar.
   */
  snoozedUntil: number | null;
  /**
   * When the thread last stopped working (its turn finished or failed, or setup failed) without the
   * user having looked at it since, or null. Cleared once they open it, or when it starts working again.
   */
  attentionAt: number | null;
  /** Last turn end, stop or request for input. Until then, use createdAt for recent-first order. */
  activityAt?: number;
  /** The issues, PRs and tickets linked to the thread (not ones removed from it), oldest first. */
  links: ThreadLink[];
  /**
   * The thread whose agent started this one through nimis's tools (create_thread), or null if the
   * user started it, or that thread has been deleted.
   */
  parentId: string | null;
  /** Where the thread was forked from, if it's a fork (see NimisApi.createThread's `fork`). */
  forkedFrom: ForkOrigin | null;
  /**
   * Whether the thread settles on its own once the PRs it's implementing are merged or closed, or
   * null to follow Settings.autoSettleMerged (see autoSettles).
   */
  autoSettle: boolean | null;
  /**
   * Whether the thread is hidden from the user's other computers (linked desktops), or null to follow
   * Settings.hideFromComputers (see hiddenFromComputers). A phone connected to this one still sees it.
   */
  hideFromComputers: boolean | null;
  /** How its agent asks the user things, or null to follow Settings.questionModes (see questionMode in dashboard.ts). Only for threads on this computer. */
  questionMode?: import("./dashboard").QuestionMode | null;
  /** An agent started it, or it's an assistant. Kept when its parent is deleted. */
  startedByAgent?: boolean;
  /**
   * Whether this is the user's long-lived assistant: one thread, in its own project (its home
   * folder), that hands work to other threads. It's pinned in the sidebar and never settles.
   */
  assistant: boolean;
  /** Stable home project ID for an assistant primary, independent of its thread and session IDs. */
  assistantId?: string;
  /** Active direct watches, in watch order. Only present on the assistant. */
  watchedThreadIds?: string[];
  assistantDisabled?: boolean;
  /** The agent's latest reply in one short line (see src/shared/headline.ts), or null before its first. */
  headline: ReplyHeadline | null;
}

/** A reply in one short line, for a notification or a glance, with the full reply a tap away in its thread. */
export interface ReplyHeadline {
  /** The reply's seq. */
  seq: number;
  /** Empty when the reply has no prose to take one from by rule (it's all a table or code). */
  text: string;
  /** By rule, at once, or rewritten by the utility model (assistant replies). */
  source: "rule" | "model";
}

/** "saving" while a new session is on its way that will replace the edited copy with other instructions. */
export type PresetUpdate = "open" | "saving";

/** What the user picks when setting up the assistant (see NimisApi.createAssistant). */
export interface CreateAssistantInput {
  /** Omitted for legacy setup. An explicit home always means restore that home only. */
  profile?: { name: string; instructions: string; assistantId?: string; presetVersion?: number };
  /** The agent it runs with: the model's provider when not given. Switched later only by a new session (not yet). */
  provider?: ProviderId;
  model?: string | null;
  permissionMode?: PermissionMode;
  /** Its home folder; NimisApi.assistantFolder() suggests one. Made, and made a git repository, if it isn't one. */
  folder?: string;
}

/** A session the user can import (see NimisApi.listSessions). */
export interface ImportableSession {
  id: string;
  title: string;
  updatedAt: number;
  /** Where it was started, and where its thread will work. */
  folder: string;
  /** The folder is one of the repository's worktrees rather than the project's own, with this branch checked out. */
  worktree: boolean;
  branch: string | null;
  /** It's open in a terminal now, as far as Nimis can tell. */
  open: boolean;
  /** Why it can't be imported, or null. */
  blocked: string | null;
}

/** Settings.autoSettleMerged until changed. */
export const DEFAULT_SETTLE_MERGED = true;

/** Whether a thread settles on its own once the PRs it's implementing are done: its own choice, else the setting's. */
export function autoSettles(thread: Pick<Thread, "autoSettle" | "assistant">, settings: Pick<Settings, "autoSettleMerged">): boolean {
  return !thread.assistant && (thread.autoSettle ?? settings.autoSettleMerged);
}

/**
 * Whether a thread is hidden from the user's other computers: its own choice, else the setting's. An
 * assistant never is: its conversation is already closed to agents there.
 */
export function hiddenFromComputers(thread: Pick<Thread, "hideFromComputers" | "assistant">, settings: Pick<Settings, "hideFromComputers">): boolean {
  return !thread.assistant && (thread.hideFromComputers ?? settings.hideFromComputers);
}

/**
 * Where a fork came from: its parent thread (which may have been deleted since) and the reply it
 * continues from, with what its session and branch start from.
 */
export interface ForkOrigin {
  threadId: string;
  /** The seq of the parent's reply the fork continues after. */
  seq: number;
  /** The parent's session, which the fork's session is forked from on its first message. */
  sessionId: string;
  /** The reply's message uuid in that session, where the fork's session cuts it off. */
  messageUuid: string;
  /** Codex forks through this completed turn, never by message id. */
  codexTurnId?: string;
  /** The commit the fork's branch started from. */
  commit: string;
  /**
   * The folders the conversation's earlier messages worked in: the parent's, after its own
   * ancestors' when it was a fork too (see forkPrompt in runner.ts).
   */
  cwds: string[];
  /** The fork's own copies of the files attached to the conversation's earlier messages, if there were any. */
  files?: string[];
}

/** A commit's short form, as git shows it. */
export function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

export type LinkKind = "github-issue" | "github-pr" | "jira";

/** A GitHub issue's or PR's state, as nimis stores it on a link. */
export type GitHubState = "open" | "draft" | "merged" | "closed";

/** How a PR's checks stand on its latest commit, counting only the newest run of each. */
export type ChecksState = "passing" | "failing" | "pending";

/** What a PR's reviews decide, as GitHub sums them up. */
export type ReviewState = "approved" | "changes-requested" | "review-required";

/** A check that failed on a PR's latest commit. */
export interface FailedCheck {
  cancelled?: true;
  name: string;
  /** Where its details are (a CI run's page), if GitHub gave one. */
  url: string | null;
  /** What the check said about itself (its output's title and summary, or a status's description), shortened; null if nothing. */
  summary: string | null;
}

/** An open PR's CI and review status. */
export interface PrStatus {
  target?: { branch: string; repo: string; base: string; baseHead: string };
  /** The open PR in the same repository this one is stacked on, or null when there's none. Missing until GitHub has said. */
  below?: number | null;
  /** The branch it merges into, when that isn't the repository's default one. */
  into?: string;
  /** The PR head commit, even without checks, or null if GitHub didn't say. */
  head: string | null;
  /** Null when the commit has no checks. */
  checks: ChecksState | null;
  /** Last settled CI result while checks rerun on this same head, for watch deduplication. */
  previousCI?: string;
  /** The checks that failed (some may have while others still run). */
  failed: FailedCheck[];
  /** GitHub returned only part of the check list. */
  incompleteChecks?: true;
  /** How many checks haven't finished yet. */
  running: number;
  /** Null when the repository doesn't require reviews and nobody has reviewed. */
  review: ReviewState | null;
  /** Review threads not resolved yet (of the last 100). */
  unresolved: number;
  /**
   * Whether it conflicts with its base branch: true or false once GitHub has worked it out, null while
   * it hasn't (it does so lazily, after the base or head moves). Missing in statuses stored before nimis asked.
   */
  conflicts?: boolean | null;
}

/** What the thread is doing with the linked item. */
export type LinkRole = "implementing" | "reviewing";

/**
 * Who linked it: nimis's own detection ("auto"), an agent through nimis's tools, or the user.
 * Detection never changes the role of, or re-adds, a link the user or an agent set or removed.
 */
export type LinkSource = "auto" | "agent" | "user";

/** A GitHub issue or PR, or a Jira ticket, linked to a thread. */
export interface ThreadLink {
  id: string;
  threadId: string;
  kind: LinkKind;
  /** "owner/repo#12" for GitHub (issues and PRs share numbering), "CLD-1234" for Jira. Unique per thread, ignoring case. */
  ref: string;
  /** Where it opens. Null for a Jira key while no Jira site is known. */
  url: string | null;
  role: LinkRole;
  source: LinkSource;
  /** Filled in when known, from a tool result or GitHub. */
  title: string | null;
  /** GitHub: "open", "draft", "merged" or "closed"; Jira: its status name. Null until known. */
  state: string | null;
  /** An open or draft PR's checks and reviews, as GitHub last reported them. Null for anything else, or until GitHub has been asked. */
  pr: PrStatus | null;
  /** Automatic re-review: last head sent or baselined, empty until first seen, absent when off. */
  reviewHead?: string;
  /** `stopped`: a stop paused it, so the user's next message to this thread or the stopped one can resume it. */
  conflictResolution?: { paused: boolean; stopped?: true; attempts: number; blocked: boolean };
  /** GitHub said it still conflicts after the last automatic attempt, so it's left to the user. */
  conflictGivenUp?: true;
  createdAt: number;
  updatedAt: number;
}

/**
 * Whether a thread is waiting on the user: it finished or failed (or its snooze ended) and they
 * haven't looked yet, or a tool call is waiting for their approval. Settled and snoozed threads never are.
 */
export function needsAttention(thread: Pick<Thread, "status" | "attentionAt" | "settledAt" | "snoozedUntil">): boolean {
  if (thread.settledAt !== null || thread.snoozedUntil !== null) return false;
  return thread.status === "awaiting-approval" || thread.attentionAt !== null;
}

/**
 * When automatic cleanup deletes a settled thread, or null if it never will (the thread isn't
 * settled, or cleanup is off). Uses the current delay, so changing it applies to settled threads too.
 */
export function cleanupDueAt(thread: Pick<Thread, "settledAt">, settings: Pick<Settings, "cleanUpAfterHours">): number | null {
  if (thread.settledAt === null || settings.cleanUpAfterHours === null) return null;
  return thread.settledAt + settings.cleanUpAfterHours * 3_600_000;
}

/** `cleanupBlocked` of a settled thread that was due while messages waited in its queue. Cleanup carries on once they're gone. */
export const CLEANUP_QUEUED = "It has queued messages.";

/** Delays offered for cleaning up settled threads, in hours. */
export const CLEANUP_DELAYS: { value: number; label: string }[] = [
  { value: 1, label: "1 hour" },
  { value: 24, label: "1 day" },
  { value: 72, label: "3 days" },
  { value: 168, label: "1 week" },
  { value: 336, label: "2 weeks" },
  { value: 720, label: "30 days" },
];

/** The snooze lengths Settings starts with, in minutes: 1 hour, 3 hours, 1 day, 3 days, 1 week. */
export const DEFAULT_SNOOZE_MINUTES: readonly number[] = [60, 180, 1440, 4320, 10080];

/** The most snooze lengths Settings keeps. */
export const MAX_SNOOZE_OPTIONS = 12;

/** The longest snooze Settings accepts, in minutes: a year. */
export const MAX_SNOOZE_MINUTES = 525_600;

const SNOOZE_UNITS: { suffix: string; minutes: number; word: string }[] = [
  { suffix: "w", minutes: 10080, word: "week" },
  { suffix: "d", minutes: 1440, word: "day" },
  { suffix: "h", minutes: 60, word: "hour" },
  { suffix: "m", minutes: 1, word: "minute" },
];

/** A snooze length in words, in the largest unit it's a whole number of: "1 hour", "3 days", "90 minutes". */
export function snoozeLabel(minutes: number): string {
  const unit = SNOOZE_UNITS.find((u) => minutes % u.minutes === 0)!;
  const n = minutes / unit.minutes;
  return `${n} ${unit.word}${n === 1 ? "" : "s"}`;
}

/**
 * Reads a snooze length typed in Settings, like "45m", "2h", "1d", "1w", "3 days" or "90" (minutes),
 * as whole minutes. Null if it isn't one, or is outside 1 minute to MAX_SNOOZE_MINUTES.
 */
export function parseSnoozeLength(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/.exec(text.trim().toLowerCase());
  if (!match) return null;
  const [, amount, unitText] = match;
  const unit = unitText === "" ? SNOOZE_UNITS[3] : SNOOZE_UNITS.find((u) => unitText === u.suffix || unitText === u.word || unitText === `${u.word}s` || (u.suffix === "m" && unitText === "min") || (u.suffix === "h" && unitText === "hr"));
  if (!unit) return null;
  const minutes = Math.round(Number(amount) * unit.minutes);
  return minutes >= 1 && minutes <= MAX_SNOOZE_MINUTES ? minutes : null;
}

/** Said when a session outlived a restart: it kept working unseen until the next nimis stopped it (see sessionProcesses.ts). */
export const SESSION_OUTLIVED_QUIT = "Its session kept running after Nimis quit, until Nimis stopped it on starting again.";

/**
 * A background task (a command run with `run_in_background`, a background sub-agent, a workflow…) that
 * a thread's session was running when nimis quit, which ended it.
 */
export interface LostTask {
  /** Original human input timestamp, for watch routing when the task is recovered. */
  directAt?: number;
  /** The session's id for the task. */
  id: string;
  /** What kind of task it was, if the session said. */
  type?: TaskType;
  description: string;
  /** The command, for a background Bash command whose call nimis stored. */
  command?: string;
}

/**
 * An image a tool returned, as stored: the file nimis saved it to beside the database (which
 * `NimisApi.toolImage` reads), or, in events stored before nimis kept images out of the database,
 * its base64 data. One with neither (its data was dropped) still says there was an image.
 */
export interface StoredImage {
  mediaType: string;
  file?: string;
  data?: string;
}

/** Part of an agent's reply: what it said, what it thought, or a tool call. */
export type ReplyBlock =
  | {
      type: "text"; text: string;
      optionalQuestions?: { title: string; options?: string[] | null }[];
      /** An optional question routed to this card, or null if rejected and shown only in chat. */
      dashboardQuestionId?: string | null;
    }
  | { type: "reasoning"; text: string }
  /**
   * `name` and `input` are as the agent gave them. Claude Code's tool names (Bash, Edit, Read, Agent…)
   * are nimis's own vocabulary: other providers' calls that do the same use the same name and input.
   */
  | { type: "tool"; id: string; name: string; input: unknown };

/** A tool call's result. */
export interface ToolResult {
  /** The tool call it answers (a ReplyBlock's `id`). */
  toolId: string;
  /** Its text; "[image]" stands for an image that can't be shown. */
  text: string;
  /** Its text is only in the answer to NimisApi.toolOutput; `text` is empty. Never stored. */
  leftOut?: true;
  images?: StoredImage[];
  isError: boolean;
  /**
   * For a call that starts a sub-agent: `launched` when the call returned at once, leaving it running
   * in the background (it ends later, with its task's events), and the tokens it used, when known.
   */
  subagent?: { launched?: true; tokens?: number };
}

/** What kind of task a session ran: a sub-agent, a background command, a workflow, or something else. */
export type TaskType = "agent" | "command" | "workflow" | "other";

/** Where a task stands, as an update or its end reports it. "paused" isn't running, but can start again. */
export type TaskStatus = "running" | "completed" | "failed" | "stopped" | "paused";

/**
 * A task (sub-agent, background command, workflow…) the session started, reported on, or ended.
 * "started" comes once (again if a paused task resumes), "progress" and "updated" any number of
 * times, "ended" once it's finished. `toolId` is the tool call that started it.
 */
export interface TaskEvent {
  /** Native Codex activity has no Claude task controls. */
  codex?: { sessionId: string; threadId: string; owner: string; resumed?: boolean };
  kind: "task";
  change: "started" | "progress" | "updated" | "ended";
  taskId: string;
  /** The sub-agent whose traffic this is (its tool call's id), if it isn't the thread's own. */
  agent?: string;
  toolId?: string;
  /** Unknown for a provider (or an older version) that doesn't say. */
  type?: TaskType;
  description?: string;
  /** Working directory of a background terminal, when the provider supplies one. */
  commandCwd?: string;
  /** A sub-agent's prompt, and what kind of sub-agent it is. */
  prompt?: string;
  agentType?: string;
  /** Moved to (or started in) the background, or back out of it. */
  background?: boolean;
  /** Housekeeping (a watcher, say) that doesn't count as the thread working. */
  ambient?: boolean;
  /** The task that started this one, if one did. */
  parentTaskId?: string;
  status?: TaskStatus;
  /** Why an ended task ended without the session reporting it to the agent (it tidied it away). */
  reason?: string;
  /** What the session said as the task ended. */
  summary?: string;
  error?: string;
  /** Tokens the task has used so far. */
  tokens?: number;
}

/** Whether a task event is about a sub-agent: one whose type says so, or that a provider gave no type for. */
export function isAgentTask(event: Pick<TaskEvent, "type">): boolean {
  return event.type === undefined || event.type === "agent";
}

/** Both ends of a Stop request must agree on which events can change the target. */
export const TURN_BOUNDARY_KINDS: readonly ThreadEvent["kind"][] =
  ["user", "turn-end", "error", "interrupted", "resumed", "new-session", "denied", "user-answer"];

/**
 * One entry in a thread's timeline. The agent's own events (session, reply, tool-results, compacted,
 * task, turn-end) are nimis's provider-neutral account of what the session did; each provider's
 * adapter turns its messages into them. The others are produced by nimis itself.
 */
export type ThreadEvent =
  /**
   * `uuid` is the one sent to the session with it, which comes back in the result that answers it.
   * `attachments` are the images and files sent with it; `text` can be empty when there are some.
   */
  /** `fromUser`: the user typed or spoke it into Nimis themselves; unset for anything a thread, schedule or Nimis sent. */
  /**
   * `scheduled`: a schedule sent it (see Scheduler.run), by id and name as it was then.
   * `fromNimis`: Nimis wrote it (an update, a note about a PR, a new session's first message), so the
   * timeline may summarize it. Unset on history from before it was recorded.
   * `resends`: the uuid of the unread message this is, sent again (see "turn-end").
   */
  | { kind: "user"; resends?: string; text: string; plainNames?: number[]; watchUpdates?: import("./watchUpdate").WatchDisplay[]; uuid?: string; attachments?: MessageAttachment[]; welcome?: true; requeued?: true; fromUser?: true; sentAt?: number; directEdit?: true; /** When the user last changed its text in the queue. */ editedAt?: number; delegatedBy?: string; scheduled?: ScheduledInput; fromNimis?: true; /** The user chose an agent-written dashboard suggestion. */ startedFromSuggestion?: true; dashboardAnswers?: import("./dashboard").DashboardReply[] }
  /** The session started (or resumed): its id, to resume it later, and the model it reported. */
  | { kind: "session"; sessionId: string; model: string | null; toolsRefreshed?: boolean }
  /**
   * Something the agent said: text, reasoning and tool calls, in order. `agent` is set for a
   * sub-agent's (the tool call that started it). `id` and `sessionId` identify it in its session,
   * where a fork is cut off. `contextTokens` is the size of the context the request that wrote it
   * sent, when the provider says. Codex supplies `phase` to distinguish commentary from a final answer.
   */
  | { kind: "reply"; directReportAt?: number; blocks: ReplyBlock[]; codexTurnId?: string; phase?: string; agent?: string; id?: string; sessionId?: string; contextTokens?: number }
  /** Results of tool calls, and (`texts`) anything else said to a sub-agent, such as its prompt. */
  | { kind: "tool-results"; results: ToolResult[]; agent?: string; texts?: string[]; beforeActivity?: boolean }
  /**
   * The agent compacted the conversation: summarized it to make room, by itself (`auto`) or when
   * asked to. `preTokens` and `postTokens` are the context's size before and after, if known.
   */
  | { kind: "compacted"; auto: boolean; preTokens: number | null; postTokens: number | null; agent?: string }
  | TaskEvent
  /**
   * A turn ended. `failure` says why one that didn't succeed failed (a stopped turn fails too; an
   * "interrupted" event before it says so). `answers` are the uuids of the messages it answered,
   * undefined when the provider (an older Claude Code) doesn't say. `sessionCostUsd` is what the
   * session has cost so far at API list prices, and `turnCostUsd` what this turn did, when known.
   */
  | {
      kind: "turn-end";
      /** The turn never began, so the agent hasn't seen what it `answers`. */
      unstarted?: true;
      codexTurnId?: string;
      commandsUnverified?: true;
      ok: boolean;
      failure?: string;
      agent?: string;
      durationMs: number;
      turns: number;
      sessionCostUsd: number | null;
      /** Latest request only, paired with the provider's reported context capacity. */
      context?: { tokens: number; capacity: number };
      turnCostUsd?: number;
      answers?: string[];
      /** Those of `answers` that a Stop discarded and the agent is known not to have read. */
      unread?: string[];
    }
  | { kind: "setup"; stream: "stdout" | "stderr" | "info"; text: string }
  /**
   * `during: "setup"` marks a failure to create or set up the worktree (or setup cut short by a quit).
   * `closes` lists the messages a turn that ended here without a result gave up on, so a later
   * restart doesn't send them again. `unread` are those the agent certainly never read.
   */
  | { kind: "error"; text: string; during?: "setup"; closes?: string[]; unread?: string[]; restoredSeqs?: number[]; /** It cut work off, rather than being a notice. */ cutOff?: true; /** Work Nimis no longer does, so nothing waits to be continued. */ gone?: true }
  /** The user denied this tool call. `reason` is what they wrote with it, if anything. */
  | { kind: "denied"; toolUseId: string; reason?: string }
  /**
   * An approval or question answered without the user: by the "Risky actions in Bypass" setting,
   * with `asleep` by the sleep mode older versions had, or with `byThread` by the agent of a thread watching this one
   * (see answer_approval).
   */
  | { kind: "auto-answered"; toolUseId: string; allowed: boolean; byThread?: string; asleep?: true }
  /** The user stopped the turn; the turn's result that follows is not a failure. */
  | { kind: "interrupted" }
  /**
   * nimis restarted during this turn and picked it up again. `uuid` is the hidden message sent to the
   * session to carry on, if one was needed; it stands for `covers`, the messages the session had
   * received but not answered, so they count as answered once it is (none, for a turn Claude Code
   * started by itself). `resends` are the messages the session never received, sent again after it.
   * `lostTasks` are the background tasks the restart ended, which the hidden message named.
   * `turnEnded` means no turn was cut off: the thread was resumed only because it lost those tasks.
   * `leftover` means the session outlived the restart, working unseen until the new nimis stopped it.
   */
  | { kind: "resumed"; directReportAt?: number; uuid?: string; covers: string[]; resends?: string[]; lostTasks?: LostTask[]; turnEnded?: true; leftover?: true }
  /**
   * Plan usage as the turn whose result follows it ended. Only for claude.ai plans, not API keys.
   * `shares` estimates how much of each window's limit the turn itself used, by window id, for
   * the windows nimis has learned enough about (see src/main/usage.ts). Events stored by the first
   * version of this left it out when there was no estimate.
   */
  | { kind: "usage"; usage: PlanUsage; shares?: Record<string, number> }
  /** An issue, PR or ticket was linked to the thread here (as it was then). Not recorded for role changes or removals. */
  | { kind: "linked"; link: ThreadLink }
  /**
   * nimis settled the thread on its own because every PR it was implementing was merged or closed (see
   * autoSettles). `links` are those PR links as they were then.
   */
  | { kind: "auto-settled"; links: ThreadLink[] }
  /**
   * Settings' disk cleanup removed the thread's worktree, keeping the thread. `branch` is the worktree's
   * branch, which was kept if `branchKept` (it had unmerged commits, or was checked out elsewhere) and deleted otherwise.
   */
  | { kind: "worktree-removed"; path: string; branch: string | null; branchKept: boolean }
  /**
   * The assistant started a new session here, with this provider and model: what came before isn't in
   * its conversation any more, only in its notes (see Backend.startNewSession).
   */
  | { kind: "new-session"; provider: ProviderId; model: string | null }
  /**
   * Nimis moved the assistant to a fresh session between turns because its context passed `percent`
   * of its window (see Backend.tryRotation). The next message carries the handoff to the new session.
   * `lost`: any thread, as the message before this was sent, because Claude Code had deleted its session.
   */
  | { kind: "handoff"; percent: number; lost?: true }
  /**
   * The thread continues on `provider` from here, in the same folder and branch. `from` did the work
   * before it. The next message starts a new session with a handoff, except with `resumed`: then the
   * thread went back to the session it had, since the other provider's never got to work.
   */
  | { kind: "provider-switched"; from: { provider: ProviderId; model: string | null } & Pick<Thread, "account" | "accountPinned">; provider: ProviderId; model: string | null; resumed?: true }
  /**
   * The thread went back to an earlier turn (see main/rollback.ts): the conversation carries on from the
   * event `to`, and what came between is undone (see undoneRanges). `prompt` is the start of the message
   * that turn answered. `from`, `provider` and `model` are set when that turn ran on another provider,
   * which the thread then returned to. `undo`: this put back what the rollback just before it undid.
   * `cutShort`: restoring the files failed partway, or Nimis closed during it, and says why. The
   * conversation didn't go back then, so `to` is the event before this one.
   */
  | { kind: "rolled-back"; to: number; prompt: string | null; undo?: true; cutShort?: string; from?: { provider: ProviderId; model: string | null } & Pick<Thread, "account" | "accountPinned">; provider?: ProviderId; model?: string | null }
  /**
   * A message of a session the user started outside Nimis and imported (see main/sessionImport.ts), kept in
   * a kind of its own so that nothing takes it for one sent here: it's no instruction or permission,
   * nothing answers it and no recovery sends it again. What only shows or quotes messages looks inside.
   */
  | { kind: "imported"; message: ImportedMessage }
  /** The imported history ends here. `cut`: the session has earlier messages that aren't shown. */
  | { kind: "import-end"; provider: ProviderId; cut?: true }
  /** Direct answers on the assistant. Only the answer is the user's. Never a resumable message. */
  | { kind: "user-answer"; uuid: string; choices: { question: string; answer: string }[] };

/** What an imported session's history can hold. The user's messages have only their text: who really wrote it can't be checked. */
export type ImportedMessage =
  | { kind: "user"; text: string }
  | { kind: "reply"; blocks: ReplyBlock[]; contextTokens?: number }
  | { kind: "tool-results"; results: ToolResult[] }
  | { kind: "compacted"; auto: boolean; preTokens: number | null; postTokens: number | null };

/** The message an imported event holds, or any other event as it is. Only for showing or quoting it. */
export function importedMessage(event: ThreadEvent): Exclude<ThreadEvent, { kind: "imported" }> {
  return event.kind === "imported" ? event.message : event;
}

/** Moving a thread to another provider (see NimisApi.switchProvider). Without a model it gets the preview's, and without an effort it keeps its own. */
export interface ProviderSwitch {
  provider: ProviderId;
  model?: string;
  effort?: EffortLevel;
}

/** What rolling a thread back would do (see NimisApi.previewRollback), or why it can't be done now. */
export type RollbackPreview = { blocked: string } | {
  blocked: null;
  /** For NimisApi.rollBack, to tell whether anything changed since. */
  state: string;
  /** The files that would change, and how. */
  files: FileChange[];
  /** Those of them that changed outside this thread's turns, so are probably the user's own edits. */
  between: string[];
  /** Files that differ from how they were at that turn but can't be put back, so stay as they are. */
  left: string[];
  /** Titles of the commits made since that turn, newest first. They stay on the branch. */
  commits: string[];
  /** Whether anything is staged, which the rollback unstages. */
  staged: boolean;
  /** The provider the thread would go back to, if it's on another now. */
  returnsTo: ProviderId | null;
};

/** The model a thread would get on another provider, keeping its effort and permission mode, and why it can't switch now, or null. */
export interface ProviderSwitchPreview {
  model: string;
  blocked: string | null;
  /** The account it would be on there, if one can be used now. */
  account?: AccountKey;
}

/** The schedule that sent a message, as it was when it fired. */
export interface ScheduledInput {
  /** Pins a queued or recovered delivery to its original task and permission ceilings. */
  check?: { task: string; mode: PermissionMode; target: PermissionMode | null };
  id: string;
  name: string | null;
}

/**
 * How long a message can wait (queued, or across a restart) before when it was delivered is worth
 * saying as well as when it was sent: to the agent (see sentNote) and on its bubble.
 */
export const DELIVERY_DELAY_NOTED_MS = 60_000;

export interface StoredEvent {
  seq: number;
  threadId: string;
  at: number;
  event: ThreadEvent;
}

/** The copy of a thread's events a page has: the version its last answer came with, its latest event and how many there are. */
export interface EventsHeld {
  /** Null before the first answer. */
  version: string | null;
  seq: number;
  count: number;
  /** Longer output of older tool calls may be left out (see ToolResult.leftOut). */
  leaveOutOldOutput?: true;
}

/** The events a page lacks, or all of them if its copy can't be shown to match. */
export interface EventsAnswer {
  version: string;
  events: StoredEvent[];
}

export interface ApprovalRequest {
  /** Backend-created draft. Generic tool approvals cannot apply it. */
  assistantProposal?: true;
  roleProposal?: { draft: TemplateInput; replace?: { id: string; updatedAt: number } };
  id: string;
  threadId: string;
  /** The tool_use block this approval is for, so the UI can show it on that tool call. */
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  reason?: string;
  /** Set when a sub-agent made the call: its task id (the `task_id` of its task events). */
  agentId?: string;
  /** When the call started waiting for the user (ms since the epoch). */
  requestedAt?: number;
}

/**
 * A message the user sent while the thread was busy, waiting its turn. The session hasn't seen it:
 * it's sent as a turn of its own once the turns before it are done, unless the user steers it into
 * the running turn or sends it now.
 */
export interface QueuedMessage {
  /** The saved schedule changed or was removed before this message could go. */
  staleSchedule?: true;
  fromUser?: boolean;
  /** The user edited it, so its text is theirs. */
  directEdit?: boolean;
  /** `dashboard`: the user's answers from the dashboard it carries. `resends`: the unread message it sends again (see the "user" event). `current`: it was meant for the running turn, which couldn't take it. */
  origin?: { plainNames?: number[]; resends?: string; current?: true; dashboard?: import("./dashboard").DashboardReply[] };
  id: string;
  threadId: string;
  /** Can be empty when it has attachments. */
  text: string;
  attachments: MessageAttachment[];
  /** Place in the thread's queue, ascending; the first is sent next. */
  position: number;
  createdAt: number;
  /**
   * The editor (in some window) it's open in, or null. While open it's held, and holds back the
   * messages behind it, until editing ends.
   */
  editor: string | null;
  /** Being sent now: the running turn was stopped for it, and it goes as soon as that turn has ended. */
  sending: boolean;
}

/** A thread's queued messages, in order. */
export interface ThreadQueue {
  /** The next message waits for its scheduling computer to reconnect. */
  waitingForCreator?: true;
  threadId: string;
  items: QueuedMessage[];
  /**
   * Why the queue stopped sending by itself (the user stopped a turn, a turn failed, the thread settled),
   * or null while it sends each message once the thread is free. A failure's pause lifts once a turn succeeds.
   * USER_PAUSE if the user switched it on themselves.
   */
  paused: string | null;
  /** The pause ends by itself once a turn succeeds, so the user can still choose to pause the queue. */
  lifts?: true;
  /** Pending watch updates can keep a pause alive without visible message rows. */
  heldUpdates?: boolean;
  /** Its thread updates wait for the assistant's background work, to reach a fresh session (see Backend.holdingForHandoff). */
  holdingForHandoff?: boolean;
  /** The thread works for one on a linked desktop, so messages wait for a turn of their own (see Backend.canJoinTurn). */
  ownTurns?: true;
}

/** Persisted even without queue rows. Only Resume clears this startup safety hold. */
export const SESSION_CHECK_PAUSE = "Check that the earlier session stopped before resuming the queue.";

/** The user paused the queue without stopping the turn. It holds an empty queue too, until they resume it. Saved, so don't reword it. */
export const USER_PAUSE = "You paused the queue.";

/** Something the user sent went unread, so what waited holds until they resume it. Saved too. */
export const UNREAD_PAUSE = "Something you sent wasn't read. Send it again if you still want it, then resume.";

/** Whether a pause for this reason also holds an empty queue. Only Resume ends it. */
export const holdsEmptyQueue = (reason: string | null | undefined) => reason === SESSION_CHECK_PAUSE || reason === USER_PAUSE;

/** Whether the user can resume the queue rather than pause it. A pause that lifts by itself can still be made to last. */
export const queueHeld = (queue: ThreadQueue | null | undefined) => !!queue?.paused && !queue.lifts;

/** Show the same queue controls and issue a revision even when there are no visible messages. */
export function hasQueueActions(queue: ThreadQueue): boolean {
  return queue.items.length > 0 || !!queue.heldUpdates || holdsEmptyQueue(queue.paused);
}

/**
 * An image or file as the composer sends it, before nimis has saved it: its file name, media type
 * (empty if unknown) and contents in base64.
 */
export interface InlineUpload {
  kind: "upload";
  name: string;
  mediaType: string;
  data: string;
}

/**
 * A file too big to send inline, already copied to nimis in pieces (`NimisApi.startUpload` and
 * `uploadChunk`), by the id startUpload gave it. It's attached as a file, whatever it holds.
 */
export interface StagedUpload {
  kind: "staged";
  name: string;
  upload: string;
  /** Its size in bytes, for the composer to show; nimis goes by what it was sent. */
  size: number;
}

/** A new attachment as a composer sends it: inline, or copied ahead in pieces. */
export type AttachmentUpload = InlineUpload | StagedUpload;

/**
 * An image or file attached to a message, as nimis keeps it: saved beside the database in the
 * thread's folder, and deleted with the thread. An image goes to the session as an image (`file` is
 * the name `NimisApi.toolImage` reads it by); any other file goes as its path, for Claude to read.
 */
export type MessageAttachment =
  | { kind: "image"; name: string; mediaType: string; file: string }
  | { kind: "file"; name: string; size: number; path: string };

/** A queued message's attachments as an edit leaves them: the ones it keeps, and new uploads. */
export type AttachmentInput = MessageAttachment | AttachmentUpload;

export interface QueuedMessagePatch {
  plainNames?: number[];
  editor: string;
  text?: string;
  editing?: boolean;
  attachments?: AttachmentInput[];
}

/** The most files one message can carry. */
export const MAX_ATTACHMENTS = 50;
/** The largest file that can be attached, in bytes. */
export const MAX_ATTACHMENT_BYTES = 2 * 1024 ** 3;
/** The largest file sent inline as base64 (InlineUpload); bigger ones are copied in pieces (StagedUpload). */
export const MAX_INLINE_UPLOAD_BYTES = 8 * 1024 * 1024;
/**
 * The most one message sends inline, in bytes, so its call stays well under remote access's 64 MB
 * (as base64). Files past it are copied in pieces first.
 */
export const MAX_INLINE_MESSAGE_BYTES = 24 * 1024 * 1024;
/** The most bytes one `uploadChunk` call carries. */
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
/** The largest image sent to the session as an image, in bytes (5 MB as base64, the Messages API's limit). */
export const MAX_IMAGE_BYTES = (5 * 1024 * 1024 * 3) / 4;

/** What the composers say when files go past the limits above. */
export const ATTACHMENT_LIMIT_TEXT = {
  size: `Files can be up to ${MAX_ATTACHMENT_BYTES / 1024 ** 3} GB.`,
  count: `A message can have up to ${MAX_ATTACHMENTS} attachments. Some weren't added.`,
};

/**
 * The largest attachment a device using nimis from afar (a phone) can open, as readAttachment sends
 * it whole as base64 in one reply, which the Mac and the phone's browser each hold several copies
 * of while it's built and decoded. Bigger ones open only on the Mac. 32 MB was the attachment limit
 * before files could be copied in pieces.
 */
export const MAX_REMOTE_DOWNLOAD_BYTES = 32 * 1024 * 1024;

/** Throws, saying why, if a file of `size` bytes is too big to open from afar (see MAX_REMOTE_DOWNLOAD_BYTES). */
export function checkRemoteDownload(name: string, size: number): void {
  if (size > MAX_REMOTE_DOWNLOAD_BYTES) throw new Error(`${name} is too big to open from here: files over ${MAX_REMOTE_DOWNLOAD_BYTES / 1024 ** 2} MB open only on the computer running Nimis.`);
}

/** How many bytes base64 data decodes to. */
export function base64Bytes(data: string): number {
  return Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

/** Send early by steering, interrupting, or sending an unchanged scheduled message while idle. */
export type QueueSend = "steer" | "now" | "scheduled";

/** Whether a provider's agent is installed where nimis runs, and where. */
export interface ProviderStatus {
  /** Available choices when requested and discovery succeeded. */
  models?: ModelChoice[];
  provider: ProviderId;
  installed: boolean;
  /** What nimis runs, when it isn't bundled with nimis. */
  path: string | null;
}

export interface Settings {
  /** What each assistant's finished work does, by its home. Absent is "alert". */
  routineUpdates: Record<string, import("./attention").RoutineUpdates>;
  alertPreview: boolean;
  /**
   * The coding agents the user runs threads with, which the model menus offer. At least one. Threads
   * of a provider turned off keep running; only new ones can't use it.
   */
  providers: ProviderId[];
  /** Prefix for branches nimis creates, e.g. "nimis/" or "yourname/". */
  branchPrefix: string;
  /** Directory that holds per-project worktree folders. */
  worktreesDir: string;
  /** The folder this computer clones GitHub repositories into, each as <repo> (see projectClone.ts). */
  clonesDir: string;
  /** The model new threads use; its provider is the one they run with (see providerOfModel). */
  defaultModel: string;
  /**
   * The model nimis's own one-shot calls use, such as naming threads, whatever a thread runs with.
   * On a plan its use counts toward that provider's limits.
   */
  utilityModel: string;
  defaultPermissionMode: PermissionMode;
  /** Safety checks and sandbox requests in bypass mode, including wide removals. */
  bypassAsks: BypassAsks;
  relaunchPolicy: RelaunchPolicy;
  defaultEffort: EffortLevel;
  /** Name threads from what they're about, and rename them as the work moves on. */
  autoTitle: boolean;
  /** Which calls start grouped in the timeline. Pending decisions always stay visible. */
  collapseToolCalls: "none" | "routine" | "all";
  intermediateText: "show" | "after" | "hide";
  /** Fetch HTTPS images in chat without waiting for a click. */
  loadRemoteImages: boolean;
  /**
   * How long a thread stays settled, in hours, before it's deleted with its worktree and branch (if
   * no work would be lost), or null for never.
   */
  cleanUpAfterHours: number | null;
  /** How long a thread is idle, in hours, before its build output is deleted (see src/main/buildOutput.ts), or null for never. */
  clearBuildAfterHours: number | null;
  /** Pick up threads that were working when nimis quit, without waiting for a message. */
  resumeOnLaunch: boolean;
  /** Assistant only: hand off to a fresh session once its context is HANDOFF_PERCENT full (see src/main/rotation.ts). */
  assistantHandoff: boolean;
  /**
   * The Jira site tickets open on, like "https://acme.atlassian.net", or "" while unknown. nimis
   * fills it in from the first Atlassian URL it sees.
   */
  jiraSite: string;
  /** Link the issues, PRs and tickets a thread works on or reviews automatically. Linking by hand works either way. */
  autoLink: boolean;
  /**
   * Settle a thread once every PR it's implementing has been merged or closed (seen happen, not
   * already so when linked). PRs it's only reviewing don't count. A thread can override this (Thread.autoSettle).
   */
  autoSettleMerged: boolean;
  /** What agents do with a question for the user: in the assistant and threads agents start, and in threads the user starts. A thread can override it (Thread.questionMode). */
  questionModes: import("./dashboard").QuestionModes;
  /** Primary message box action while a turn is running, chosen on the computer showing it. */
  assistantAction: ComposerAction;
  workerAction: ComposerAction;
  /** Show Claude Code's suggested next message in the empty message box of an ordinary thread. */
  suggestReplies: SuggestedReplies;
  /** Hide threads from linked desktops, though not from phones connected to this one. A thread can override this (Thread.hideFromComputers). */
  hideFromComputers: boolean;
  /**
   * Send a standalone thread a message when checks fail, or new review comments arrive on a PR it's implementing, so it can fix them. Off by default, since each
   * message starts a turn.
   */
  notifyPrActivity: boolean;
  resolveConflicts: boolean;
  /** The lengths a thread can be snoozed for, in minutes, shortest first. */
  snoozeMinutes: number[];
  /** Play a sound when a thread needs the user (it finished, failed or wants an approval). */
  alertSound: boolean;
  /** Allow explicit wake requests through nimis MCP. */
  wakeAlarms: boolean;
  /**
   * When a thread needs the user while nimis is in the background (desktop app only), show a system
   * notification (Allow and Deny on an approval's, Open on the others') and bounce the Dock icon
   * (flash the taskbar button elsewhere).
   */
  alertNotify: boolean;
  /** The editor a thread's folder opens in: a preset id from EDITORS (src/shared/openIn.ts), or "custom" for `editorCommand`. */
  editor: string;
  /** The editor command when `editor` is "custom", run in the user's login shell with the folder as its last argument. */
  editorCommand: string;
  /** The terminal a thread's folder opens in: a preset id from TERMINALS, or "custom" for `terminalCommand`. */
  terminal: string;
  /** The terminal command when `terminal` is "custom", like `editorCommand`. */
  terminalCommand: string;
  /** The user's own instructions for the commit messages and PRs the utility model writes for Commit & PR; empty for none. */
  commitInstructions: string;
  /**
   * Stop an account's work once one of its weekly plan limits reaches this percentage (see
   * usageStopFor), or null for never. Each account stops on its own: the others' threads carry on.
   * Has no effect with an API key, which reports no plan usage.
   */
  usageStopPercent: number | null;
  /**
   * How many heavy builds and tests threads may run at once, taking turns through the request_slot
   * tool (see src/main/slots.ts), or null for off: no slots, and threads run them whenever they like.
   */
  buildSlots: number | null;
  /** How threads pick the models and efforts of the workers they start (see src/shared/workerModels.ts). */
  workerModels: WorkerModels;
  /** The speech model the composer's microphone transcribes with, on this machine, or "off" to hide the microphone. */
  voiceModel: VoiceModel;
  /** Words voice input should know how to spell (names, identifiers, jargon), comma-separated. */
  voiceVocabulary: string;
  /** Whether replies can be read aloud (by a speech model on this machine), on every device. Each device picks its voice, speed and auto-read itself. */
  readAloud: boolean;
  /**
   * The ntfy topic the assistant's notifications go to (its full URL, on ntfy.sh or the user's own
   * server), read by the ntfy app on their phone; empty for none (see notify_user).
   */
  ntfyTopic: string;
  /** An access token for an ntfy topic that needs one; empty for none. */
  ntfyToken: string;
  /**
   * Whether replies the Even G2 glasses get in time are also sent to the phone through ntfy, so iOS
   * Announce Notifications can read them aloud on AirPods (see Backend.askAssistant). Late replies are
   * sent there as before, once.
   */
  glassesPhoneReplies: boolean;
  /** Daily local times on the Mac, in HH:mm. */
  phoneQuietHours: { enabled: boolean; start: string; end: string };
  /** The accounts of every provider, only to read: they change through addAccount and the calls after it. Absent from older hosts. */
  accounts?: ProviderAccount[];
  /** Older hosts lack home-specific settings and ignore profile arguments. */
  assistantProfiles?: boolean;
}

/** A link a thread's creator names for it: a target as addLink takes it, and a role. */
export interface ExplicitLink {
  target: string;
  role?: LinkRole;
}

export interface CreateThreadInput {
  /** Resolve the selected instructions again at launch and reject stale revisions. */
  workerRole?: Pick<PromptTemplate, "id" | "updatedAt">;
  projectId: string;
  prompt: string;
  /** Images and files to send with the first message. */
  attachments?: AttachmentUpload[];
  /**
   * A title the user chose themselves. It's kept as given and turns automatic naming off for the
   * thread, so never pass a placeholder or a suggestion here.
   */
  title?: string;
  /** "worktree" creates a new branch and worktree; "local" runs in the project root. The project's default when not given. */
  workspace?: Workspace;
  /** The coding agent to run it with: the provider of `model` when not given, else the default model's. */
  provider?: ProviderId;
  /** The account of `provider` to run it on. Automatic picks one when not given (see automaticAccount). */
  account?: AccountKey;
  model?: string;
  permissionMode?: PermissionMode;
  effort?: EffortLevel;
  /**
   * Forks this thread from the end of one of its turns: `seq` is the turn's last reply (see
   * forkPoints). The fork runs in a new worktree whatever `workspace` says, in the same project.
   */
  fork?: { threadId: string; seq: number };
  /**
   * Whether it starts hidden from the user's other computers (see Thread.hideFromComputers), whatever
   * the setting. One asked for from another computer starts visible, so whoever asked can reach it. A
   * thread started by, or forked from, a hidden one starts hidden either way.
   */
  hideFromComputers?: boolean;
  links?: ExplicitLink[];
}

/** See NimisApi.listPrivateThreads. */
export interface PrivateThreads {
  threads: {
    id: string;
    title: string;
    /** Its project's name; null without one. */
    project: string | null;
    updatedAt: number;
    /** Its worktree, if it has one that still exists, and what deleting that would lose (null for nothing). */
    worktree: { path: string; atRisk: string | null } | null;
    /** What an earlier attempt to remove its worktree left on disk, and where; null for nothing. */
    leftover: string | null;
  }[];
  /** How many of the former private window's conversations couldn't be read in yet. The next start tries again. */
  unread: number;
  /** Copies of the database from before earlier updates, which can hold private conversations. */
  copies: string[];
}

/**
 * Work that starts by itself: a prompt that nimis sends when the schedule comes due, as the first
 * message of a new thread or as a message to an existing one.
 */
export interface ScheduleRoute {
  provider: ProviderId;
  targetMode: PermissionMode | null;
  assistantId: string;
  primaryId: string;
  delivery: "assistant" | "thread" | "worker";
  roleId?: string;
  condition: "ready" | "attention";
}

export interface Schedule {
  /** Live view only. A persisted claim without a running launch needs inspection. */
  launching?: true;
  /** Live only, while a dispatched message waits in a thread's queue. */
  queuedThreadId?: string;
  /** Send this attention-dependent prompt without opening the recipient and clearing unread. */
  queuedAttentionId?: string;
  /** A previous task is still waiting in this thread. */
  reviewQueue?: string;
  /** Pinned at save. Assistant routes never send phone notifications. */
  route?: ScheduleRoute & { accessRevision: string };
  id: string;
  projectId: string;
  /** What the list calls it. */
  name: string;
  prompt: string;
  when: ScheduleWhen;
  /** The thread the prompt is sent to, or null to start a new thread each time. */
  threadId: string | null;
  /** For a new thread: where it runs, and its model, permission mode and effort. */
  workspace: Workspace;
  model: string;
  permissionMode: PermissionMode;
  effort: EffortLevel;
  /** For a new thread: the account it runs on, or absent for Automatic to pick one each time. */
  account?: AccountKey;
  /** With none picked: the one its runs stay on all the same, as other work of the thread that made it does. Not stored. */
  staysOn?: AccountKey;
  /** A paused schedule doesn't run until it's resumed; runs it misses meanwhile are skipped. */
  paused: boolean;
  /** When it runs next, or null while paused or once a one-off schedule has run. */
  nextRunAt: number | null;
  lastRunAt: number | null;
  /** The thread its last run started or wrote to. */
  lastThreadId: string | null;
  /** Why its last run didn't happen (work was stopped at the usage limit, the thread was gone…), or null. */
  lastError: string | null;
  /** First missed occurrence on resume, until the next dispatch. */
  skippedAt?: number;
  creatorId?: string;
  createdAt: number;
  updatedAt: number;
}

/** What the user sets on a schedule. An empty name is filled in from the prompt. */
export type ScheduleInput = Pick<Schedule, "projectId" | "name" | "prompt" | "when" | "threadId" | "workspace" | "model" | "permissionMode" | "effort" | "account"> & { route?: ScheduleRoute };

export interface CodexHistory {
  /** Observed requests grouped by turn and minute for local calendar boundaries. Cached input and reasoning are already included. */
  tokens: {
    at: number;
    threadId: string;
    threadTitle: string | null;
    projectName: string | null;
    turnId: string;
    input: number;
    output: number;
    /** Unknown if any request in this group lacked the breakdown. */
    cached: number | null;
    reasoning: number | null;
  }[];
  /** Account-wide observations, never additive or attributed to a thread. */
  snapshots: { source: "summary" | "report"; account: AccountKey; at: number; windowId: string; utilization: number; resetsAt: number | null }[];
}

/** Plan usage by account, for those that have reported it. A provider's existing sign-in goes by the provider's id. */
export type ProviderUsage = Partial<Record<AccountKey, PlanUsage>>;

/** One of a claude.ai plan's usage limits, such as the 5-hour or the weekly one. */
export interface UsageWindow {
  /** When this Codex bucket was sampled, for startup reads racing live reports. */
  reportedAt?: number;
  /** Named duration, with :limitId appended for additional Codex buckets. */
  id: string;
  /** How much of the limit is used, from 0 to 1. */
  utilization: number;
  /** When the window resets, in milliseconds since the epoch. */
  resetsAt: number | null;
  /** "rejected" once the limit is reached. */
  status: string;
  /**
   * When the provider reset this limit early, if it did so in this period: usage went back to about
   * nothing while the reset time stayed the same. Kept by nimis, not reported.
   */
  startedAt?: number;
  /**
   * Utilization readings from as far back as the window is long, oldest first, from which a weekly
   * window's pace is told (see `pastUse` in the renderer's usagePace.ts). They run across resets, each marked by a
   * reading of 0, and rise in between. Kept by nimis, not reported.
   */
  readings?: UsageReading[];
}

/** A window's utilization as reported at a moment. */
export interface UsageReading {
  at: number;
  utilization: number;
}

/** The plan's usage limits as last reported by any session. Account-wide, not per thread. */
export interface PlanUsage {
  /** Start of the latest full Codex read, including limits it retired. */
  snapshotAt?: number;
  windows: UsageWindow[];
  /** When it was last reported or read. */
  at: number;
  /**
   * Why Nimis isn't reading this usage between turns right now: the login doesn't offer it
   * ("unavailable"), the last read failed, or the provider is turned off. Set only on usage handed
   * out, never stored.
   */
  notRefreshed?: "unavailable" | "failed" | "off";
}

/** How usage keeps up to date, by whether Nimis can read it between turns (PlanUsage.notRefreshed). */
export const USAGE_REFRESH_NOTES: Record<NonNullable<PlanUsage["notRefreshed"]> | "read", string> = {
  read: "Nimis checks every few minutes and as threads run.",
  unavailable: "This login doesn't share usage between turns, so it updates only as threads run.",
  failed: "Nimis couldn't check it between turns, so it updates as threads run until a check works.",
  off: "Nimis doesn't check it while it's turned off in Settings.",
};

/**
 * One finished turn in the usage history (see the turn_usage migration in src/main/db.ts). Kept
 * after its thread and project are deleted.
 */
export interface TurnUsage {
  threadId: string;
  projectId: string;
  /** The thread's title now, or its final title once it's deleted. */
  threadTitle: string;
  /** False once the thread is deleted. */
  threadExists: boolean;
  /** Null once the project is removed. */
  projectName: string | null;
  /** The provider whose plan (or API key) the turn used. */
  provider: ProviderId;
  /** The account it ran on (see threadAccount). */
  account: AccountKey;
  /** When the turn finished. */
  at: number;
  /** What the turn cost at API list prices. On a plan it's spent from the plan's limits instead. */
  costUsd: number;
  /**
   * On a plan (a session that reported plan usage), the turn's estimated share of each limit it could
   * be estimated for, by window id (empty until nimis has learned enough, see src/main/usage.ts).
   * Null off a plan, as with an API key.
   */
  shares: Record<string, number> | null;
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly Opus",
  seven_day_sonnet: "Weekly Sonnet",
  seven_day_overage_included: "Weekly with extra usage",
  overage: "Extra usage",
};

/** Only additional Codex buckets have a suffix. Their ids can themselves contain colons. */
export function usageWindowParts(id: string) {
  const separator = id.indexOf(":");
  return separator > 0 ? { duration: id.slice(0, separator), limitId: id.slice(separator + 1) } : { duration: id, limitId: null };
}

const HOUR = 3_600_000;

/** How long each window lasts, by Claude Code's name for it. Windows not listed have no pace. */
export function windowLength(id: string): number | null {
  id = usageWindowParts(id).duration;
  if (id === "five_hour") return 5 * HOUR;
  if (id === "seven_day" || id.startsWith("seven_day_")) return 7 * 24 * HOUR;
  return null;
}

/** When a window's current period began, early resets included; null when its length or reset time isn't known. */
export function windowStart(w: UsageWindow): number | null {
  const length = windowLength(w.id);
  if (length === null || w.resetsAt === null) return null;
  return Math.max(w.resetsAt - length, w.startedAt ?? -Infinity);
}

export function usageWindowLabel(id: string): string {
  const { duration, limitId } = usageWindowParts(id);
  const name = WINDOW_LABELS[duration] ?? duration.replaceAll("_", " ");
  const label = limitId ? `${name} (${limitId})` : name;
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

/**
 * Usage as it stands at `now`: a window whose reset time has passed is back to nothing used,
 * whatever the last report said. Claude Code only reports usage as sessions make requests, so the
 * last report can be from before a reset.
 */
export function usageAt(usage: PlanUsage, now: number): PlanUsage {
  return { ...usage, windows: usage.windows.map((w) => (windowHasReset(w, now) ? { ...w, utilization: 0, status: "allowed" } : w)) };
}

/** Whether a window's reset time has passed by `now`. */
export function windowHasReset(w: UsageWindow, now: number): boolean {
  return w.resetsAt !== null && w.resetsAt <= now;
}

/** The window closest to its limit, which is the one that will stop work first. */
export function tightestWindow(usage: PlanUsage | null | undefined): UsageWindow | null {
  if (!usage?.windows.length) return null;
  return usage.windows.reduce((a, b) => (b.utilization > a.utilization ? b : a));
}

/** The most Settings.buildSlots can be. */
export const MAX_BUILD_SLOTS = 8;

/** The thresholds Settings offers for Settings.usageStopPercent. */
export const USAGE_STOP_PERCENTS = [80, 90, 95];

/** Whether a window is one of the plan's weekly limits: the overall one or a model's ("seven_day_opus"...). */
const isWeeklyWindow = (id: string) => id.startsWith("seven_day");

/** Why nimis has stopped an account's work (see usageStopFor). */
export interface UsageStop {
  /** What to call whose threads are stopped: the provider, or one of its accounts (see accountName). */
  name: string;
  /** The threshold it stopped at, as a percentage (Settings.usageStopPercent). */
  percent: number;
  /** The weekly window closest to its limit, at or past the threshold. */
  window: UsageWindow;
  /** When every weekly window at or past the threshold has reset, if they all report a reset time. */
  liftsAt: number | null;
}

/**
 * Whether work is stopped at `now`: `percent` is set and a weekly window (one that hasn't reset
 * since the last report) has reached it. Null otherwise, and always for an API key, which reports
 * no usage. The backend and the UI both decide by this.
 */
export function usageStopFor(provider: ProviderId, usage: PlanUsage | null | undefined, percent: number | null, now: number, name = providerLabel(provider)): UsageStop | null {
  if (!usage || percent === null) return null;
  const over = usageAt(usage, now).windows.filter((w) => (provider === "codex" ? w.id === "seven_day" : isWeeklyWindow(w.id)) && w.utilization * 100 >= percent - 1e-9);
  const window = tightestWindow({ windows: over, at: usage.at });
  if (!window) return null;
  const liftsAt = over.every((w) => w.resetsAt !== null) ? Math.max(...over.map((w) => w.resetsAt!)) : null;
  return { name, percent, window, liftsAt };
}

/**
 * Why work is stopped and how it can start again, for a stopped thread's timeline, a refused
 * message or thread, and the UI. `resetsIn` says when the limit resets ("3d 4h"), if known, and
 * `machine` which linked computer it's about.
 */
export function describeUsageStop(stop: UsageStop, resetsIn?: string, machine?: string): string {
  const { name } = stop;
  const limit = `${usageWindowLabel(stop.window.id).toLowerCase()} limit`;
  const again =
    stop.liftsAt === null
      ? `They can start again when you raise or turn off that setting (${name} didn't say when the limit resets).`
      : `They can start again when the ${limit} resets${resetsIn ? ` in ${resetsIn}` : ""}, or when you raise or turn off that setting.`;
  const why = `${limit} is at ${formatPercent(stop.window.utilization)}, and Settings${machine ? ` on ${machine}` : ""} say to stop at ${stop.percent}%. ${again}`;
  // Its other accounts' threads may carry on there, which that computer doesn't say.
  return machine ? `Threads using this ${name} plan are stopped: its ${why}` : `Nimis stopped ${name}'s threads: its ${why}`;
}

/**
 * A thread's embedded browser page, as the panel shows it. Pages live in memory only: they're gone
 * after a restart, and when the thread is settled or deleted.
 */
export interface BrowserState {
  threadId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Why the page's last load failed (a refused connection, a crash), until the next load starts. */
  error: string | null;
  /**
   * How the panel shows the page: "native" means the host draws it over the panel's placeholder
   * (Electron's WebContentsView, placed with `placeBrowser`); "frame" means the panel shows `url`
   * in an iframe itself (the browser sandbox).
   */
  display: "native" | "frame";
  /** How wide the page lays out; see BrowserViewport. */
  viewport: BrowserViewport;
}

/**
 * How wide a thread's page lays out, whatever the size of the panel showing it. "desktop" is at least
 * DESKTOP_VIEWPORT_WIDTH CSS pixels, scaled down to fit a narrower panel and as wide as a wider one;
 * "fit" is as wide as the panel, at full size; a number is exactly that many CSS pixels, scaled down
 * to fit a narrower panel and centred in a wider one. A fixed width ("desktop" or a number) is no
 * taller than maxViewportHeight.
 */
export type BrowserViewport = "desktop" | "fit" | number;

export const DESKTOP_VIEWPORT_WIDTH = 1280;
/** The widths a viewport may be set to, in CSS pixels. */
export const MIN_VIEWPORT_WIDTH = 240;
export const MAX_VIEWPORT_WIDTH = 3840;
/** The smallest a page can be scaled (Chromium's lowest zoom). */
const MIN_PAGE_ZOOM = 0.25;

/** Whether `value` is a viewport a page may be set to. */
export function isBrowserViewport(value: unknown): value is BrowserViewport {
  return value === "desktop" || value === "fit" || (Number.isInteger(value) && (value as number) >= MIN_VIEWPORT_WIDTH && (value as number) <= MAX_VIEWPORT_WIDTH);
}

/**
 * The tallest a fixed-width page laid out `width` CSS pixels wide gets, as a real screen of that width
 * would be: a phone in portrait (19.5:9) below 600, a tablet in portrait (4:3) below 1024, and a
 * monitor no squarer than 5:4 from there. A "desktop" page is always a monitor, even when a tiny panel
 * lays it out narrower than 1024 (at the lowest zoom). Without it a fixed-width page in a tall, narrow panel would lay out
 * far taller than any screen (1280×2058, say), and screenshots of it would be mostly empty.
 */
export function maxViewportHeight(width: number, viewport: BrowserViewport): number {
  return Math.round(width * (viewport === "desktop" || width >= 1024 ? 4 / 5 : width < 600 ? 19.5 / 9 : 4 / 3));
}

/**
 * Where a page with this viewport shows in a panel `width` × `height` CSS pixels, relative to the
 * panel's top left, and the zoom it's drawn at. The page lays out at `width / zoom` × `height / zoom`.
 * A fixed-width page ("desktop" or a number) is no taller than maxViewportHeight, at the top of a
 * panel that's taller still; "fit" always fills the panel.
 */
export function viewportLayout(width: number, height: number, viewport: BrowserViewport): BrowserRect & { zoom: number } {
  if (viewport === "fit" || width <= 0) return { x: 0, y: 0, width, height, zoom: 1 };
  const target = viewport === "desktop" ? DESKTOP_VIEWPORT_WIDTH : viewport;
  const zoom = Math.min(1, Math.max(MIN_PAGE_ZOOM, width / target));
  const shown = viewport === "desktop" ? width : Math.min(width, Math.round(target * zoom));
  const tallest = Math.round(maxViewportHeight(shown / zoom, viewport) * zoom);
  return { x: Math.floor((width - shown) / 2), y: 0, width: shown, height: Math.min(height, tallest), zoom };
}

/**
 * Where a host that draws the page itself puts it for a panel at `rect` (in the renderer's CSS
 * pixels), in window pixels, and the page's zoom, given the window's own zoom. The page lays out at
 * the same size as viewportLayout gives at any window zoom, as an iframe in the panel would, except
 * where that would take the page's zoom below Chromium's quarter: there it lays out narrower.
 */
export function placePage(rect: BrowserRect, windowZoom: number, viewport: BrowserViewport): BrowserRect & { zoom: number } {
  const fit = viewportLayout(rect.width, rect.height, viewport);
  return {
    x: Math.round((rect.x + fit.x) * windowZoom),
    y: Math.round((rect.y + fit.y) * windowZoom),
    width: Math.max(1, Math.round(fit.width * windowZoom)),
    height: Math.max(1, Math.round(fit.height * windowZoom)),
    zoom: Math.max(MIN_PAGE_ZOOM, fit.zoom * windowZoom),
  };
}

/** A viewport's name, for the agent ("Desktop (1280 px or wider)", "390 px wide"). */
export function viewportLabel(viewport: BrowserViewport): string {
  if (viewport === "desktop") return `Desktop (${DESKTOP_VIEWPORT_WIDTH} px or wider)`;
  if (viewport === "fit") return "Fit the panel";
  return `${viewport} px wide`;
}

/**
 * The name of the MCP server that gives a session its browser tools, so they're named
 * `mcp__nimis-browser__navigate` and so on. Prefixed so it can't clash with a "browser" server in
 * the user's own Claude Code settings.
 */
export const BROWSER_SERVER = "nimis-browser";
export const BROWSER_TOOL_PREFIX = `mcp__${BROWSER_SERVER}__`;

/** Where the thread's page sits in the window, in CSS pixels from the top left of the page. */
export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserNavigation = { kind: "url"; url: string } | { kind: "back" } | { kind: "forward" } | { kind: "reload" };

/**
 * What the user typed in the URL bar as a URL to load: a scheme is kept, something that looks like
 * a host (localhost:3000, example.com/path, 127.0.0.1) gets http:// for local hosts and https://
 * otherwise. Returns null for anything else, which the panel shows as an error.
 */
export function normalizeUrl(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  if (text === "about:blank") return text;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      return new URL(text).href;
    } catch {
      return null;
    }
  }
  if (/\s/.test(text)) return null;
  const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(text);
  if (!local && !/^[^/:]+\.[^/:]+(:\d+)?(\/|$)/.test(text)) return null;
  try {
    return new URL(`${local ? "http" : "https"}://${text}`).href;
  } catch {
    return null;
  }
}

/** How a file differs from what it's compared with. */
export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed";

/** One file's change in a thread's diff. */
export interface FileChange {
  /** A staged deletion with a new untracked file at the same path. */
  separateDeletion?: boolean;
  path: string;
  /** Where a renamed file was before. */
  oldPath: string | null;
  status: FileChangeStatus;
  /** Lines added and removed; null for a binary file (or an untracked one too large to count). */
  added: number | null;
  removed: number | null;
  /** A new file git doesn't track yet (only among uncommitted changes). */
  untracked?: boolean;
}

export function reviewKey({ source, path, separateDeletion }: ReviewRequest) {
  // Staging a new file must not change its baseline. A deletion can coexist
  // with an untracked replacement at the same path.
  return JSON.stringify([source, path, !!separateDeletion]);
}
/** For binary comparisons each side is a raster data URL, a fallback message,
 * or an empty string for an absent side. Only text can be marked viewed. */
export interface ReviewFile {
  mode?: string;
  oldMode?: string;
  before: string;
  after: string;
  binary?: boolean;
  binaryVersion?: string;
}
export interface ReviewList {
  files: FileChange[];
  revision: string;
  warning?: string;
}
export interface ReviewRequest {
  /** If this matches binaryVersion, the viewer already has both sides and they come back empty. */
  knownBinary?: string;
  separateDeletion?: boolean;
  source: string;
  path: string;
  untracked?: boolean;
  revision?: string;
}

/** The two parts of a thread's diff: commits since its base, and what isn't committed yet. */
export type ChangeSection = "committed" | "uncommitted";

/** How much disk a worktree takes. */
export interface WorktreeSize {
  bytes: number;
  /** How much of it is build output and installed dependencies (node_modules, target and the like). */
  buildBytes: number;
}

/**
 * How much disk something takes, as far as it has been measured: a folder, or a total of several.
 * Sizes are measured in the background and cached (see storage.ts), so one can be on its way.
 */
export interface StorageSize {
  /** What's been measured so far. */
  bytes: number;
  /** How much of `bytes` is build output and installed dependencies (node_modules, target and the like). */
  buildBytes: number;
  /** Some of it is being measured right now. */
  measuring: boolean;
  /** Some of it isn't counted in `bytes`: not measured yet, or it couldn't be. */
  partial: boolean;
  /** Measuring some of it failed the last time it was tried (a du that timed out, say); `bytes` has its earlier size, if any. */
  failed: boolean;
  /** When the oldest measurement in it was taken, or null when nothing has been measured. */
  measuredAt: number | null;
}

/** What one part of what Nimis keeps on disk is (see StorageReport.buckets). */
export type StorageBucketId = "worktrees" | "orphans" | "images" | "database" | "voice" | "read-aloud" | "relaunch" | "assistant" | "app";

export interface StorageBucket {
  id: StorageBucketId;
  label: string;
  /** What's in it, in a sentence. */
  description: string;
  /** The folder it is, when it's one folder; null when it's spread out (every thread's worktree, say). */
  path: string | null;
  size: StorageSize;
}

/** What one thread keeps on disk. */
export interface ThreadStorage {
  threadId: string;
  projectId: string;
  /** Its worktree, or null when it has none (a local thread, or one whose worktree was removed). */
  worktree: StorageSize | null;
  /** The images from its tool calls and the files attached to its messages. */
  images: StorageSize;
  /** Both together. */
  total: StorageSize;
}

/** Which threads getStorage measures: one, a project's, or everything Nimis keeps. */
export type StorageScope = { threadId: string } | { projectId: string } | { all: true };

/** What NimisApi.getStorage returns: the sizes known now, while any missing are measured. */
export interface StorageReport {
  /** The threads in the scope, largest first. */
  threads: ThreadStorage[];
  /** For { all: true }: every part of what Nimis keeps, largest first. Empty for a thread or a project. */
  buckets: StorageBucket[];
  /** Everything in the scope together. */
  total: StorageSize;
}

/** The space on the disk worktrees are on, in bytes. */
export interface DiskSpace {
  free: number;
  total: number;
  /** There's little left (see src/main/diskSpace.ts). */
  low: boolean;
  /** The user hasn't dismissed the warning about that yet. It comes once, and again only after space has recovered. */
  warn: boolean;
}

/** What builds left in a thread's worktree that can be deleted and built again. */
export interface BuildOutputThread {
  threadId: string;
  size: StorageSize;
  /** Why it can't be cleared now (the thread is working, say), or null. */
  blocked: string | null;
  /** When the thread last did anything. */
  idleSince: number;
}

/**
 * A worktree nimis made or looks after, as Settings' disk cleanup lists it: one a thread owns, or any
 * other in the worktrees folder. The user's own worktrees elsewhere aren't listed.
 */
export interface DiskWorktree {
  projectId: string;
  path: string;
  /** The branch it has checked out, or null when detached. */
  branch: string | null;
  /** The thread it belongs to (or is being created for), or null when no thread has it. */
  thread: { id: string; title: string; status: ThreadStatus; settled: boolean } | null;
  /** Its folder is gone and git still lists it, until it's pruned. */
  missing: boolean;
  /** Locked with `git worktree lock`, so git won't remove or prune it. */
  locked: boolean;
  /** Why removing it would lose work (uncommitted changes, say), or null. */
  atRisk: string | null;
  /** Commits on it that no remote branch has (removing it keeps their branch), or null without a remote or folder. */
  unpushed: number | null;
  /** Why Remove isn't offered for it (it has a thread that isn't settled, say), or null when it is. */
  notRemovable: string | null;
}

/** What pruning found: how many missing worktrees git was told to forget. */
export interface PruneResult {
  pruned: number;
}

/** A branch's open PR on GitHub. */
export interface BranchPr {
  number: number;
  url: string;
  title: string;
}

/** What Commit & PR would do for a thread's branch, with text for the user to edit (see NimisApi.draftCommitPr). */
export interface CommitPrDraft {
  branch: string;
  /** The remote's default branch the PR goes into, e.g. "main". */
  base: string;
  /** Files with uncommitted changes, which get committed; 0 when there's nothing to commit. */
  uncommitted: number;
  /** Their `git status --porcelain` lines (status, then path), at most the first 200, for the user to check. */
  files: string[];
  /** Commits the remote doesn't have yet, before committing. */
  unpushed: number;
  /** The branch's open PR: then the changes are only committed and pushed. */
  pr: BranchPr | null;
  commitMessage: string;
  title: string;
  body: string;
  /** Why the text is a stand-in (the thread's title) rather than the utility model's, or null. */
  note: string | null;
  /** Names what the branch's files hold, committed or not: another value means they've changed. Null if git couldn't say. */
  changes: string | null;
}

export interface CommitPrRequest {
  /** Used when there's something to commit. */
  commitMessage: string;
  /** Used when the branch has no PR yet. */
  title: string;
  body: string;
  draft: boolean;
}

export interface CommitPrResult {
  /** The commit made, or null when there was nothing to commit. */
  commit: string | null;
  /** The PR the branch went to: the one it had, or the one just opened (`created`). */
  pr: { url: string; number: number; created: boolean };
}

/** Lines added and removed across a thread's changes, and how many files changed. */
export interface ChangeTotals {
  added: number;
  removed: number;
  files: number;
}

/** Whether two counts of a thread's changes are the same (two nulls, nothing counted, are). */
export function sameTotals(a: ChangeTotals | null | undefined, b: ChangeTotals | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.added === b.added && a.removed === b.removed && a.files === b.files;
}

/** What a thread has changed. */
export interface ThreadChanges {
  /** HEAD used for the committed comparison, null without a base. */
  head: string | null;
  /**
   * What the committed changes are compared with: where the thread's branch forked from the remote's
   * default branch (or the project's branch, with no remote). Null for a thread with no worktree of its own,
   * which shows only the checkout's uncommitted changes (whoever made them), or when no base can be found.
   */
  base: { ref: string; commit: string } | null;
  committed: FileChange[];
  /** Changes to tracked files (staged or not) and untracked files the repository doesn't ignore. */
  uncommitted: FileChange[];
  /** Untracked files beyond the first few hundred aren't listed or counted. */
  untrackedOmitted: number;
  totals: ChangeTotals;
}

/** What one of a thread's turns changed in its checkout, whoever changed it (see main/turnSnapshots.ts). */
export interface TurnChanges {
  /** The event that ended the turn: its result, or the error that cut it off. */
  seq: number;
  at: number;
  files: number;
  added: number;
  removed: number;
  /** The start of the message that began the turn; null when none did. */
  prompt: string | null;
  /** Why the turn's changes weren't recorded, or null. */
  problem: string | null;
  /**
   * Where the changes are counted from, when not from the turn's own start: an earlier turn (the end of
   * the one before if it left work running in the background or this one's start was missed, or the start
   * of the first one since that couldn't be recorded), before a quit that it was resumed after, or for a
   * first turn whose start was missed, the commit the thread was on. "rollback": this isn't a turn but
   * what rolling the thread back changed, from just before to just after.
   */
  since: "last-turn" | "resumed" | "commit" | "rollback" | null;
  /** Nimis closed during the turn, so its end is what the folder held when Nimis opened again. */
  reopened: boolean;
  /** Changed files too large to show. */
  skipped: number;
}

/** A turn's changes as a review source (see ReviewRequest.source), and the turn of one, or null for another source. */
export const turnSource = (seq: number) => `turn:${seq}`;
export function turnOf(source: string): number | null {
  const m = /^turn:([1-9]\d*)$/.exec(source);
  return m ? Number(m[1]) : null;
}

/** Pushed from main to renderer. */
export type BackendEvent =
  | { type: "thread-updated"; thread: Thread }
  | { type: "thread-deleted"; threadId: string }
  | { type: "thread-event"; event: StoredEvent }
  /** Text Claude is writing right now (not persisted); null once the finished message arrives. */
  | { type: "thread-partial"; threadId: string; text: string | null }
  /** A title is being generated for the thread (not persisted). */
  | { type: "thread-titling"; threadId: string; titling: boolean }
  /** The thread's session started or finished compacting its conversation (not persisted). */
  | { type: "thread-compacting"; threadId: string; compacting: boolean }
  | { type: "approval-requested"; request: ApprovalRequest }
  | { type: "assistant-settings-changed"; threadId: string }
  /** An assistant's checklist or its watches on linked Macs changed (see getAssistantTracking). */
  | { type: "assistant-tracking-changed"; threadId: string }
  /** Something on the dashboard changed. Read it again (see getDashboard). */
  | { type: "dashboard-changed" }
  /** `answered`: by the user or a watching thread's agent, rather than cancelled. */
  | { type: "approval-resolved"; id: string; threadId: string; answered?: boolean }
  /** The thread's session's tasks that are running now (not persisted). */
  | ({ type: "tasks-changed"; threadId: string } & LiveTasks)
  | { type: "projects-changed" }
  | { type: "project-collapse-changed"; projectId: string; collapsed: boolean }
  /** A template or worker role was added, changed or deleted, or went with its project. */
  | { type: "templates-changed" }
  | { type: "codex-tokens-updated" }
  | { type: "usage-updated"; account: AccountKey; usage: PlanUsage }
  /** Building nimis from a branch made progress (desktop app only; not persisted). */
  | { type: "relaunch-updated"; state: RelaunchState }
  | { type: "queue-updated"; queue: ThreadQueue }
  /** A schedule was added, changed, run or removed: every schedule, as listSchedules gives them. */
  | { type: "schedules-changed"; schedules: Schedule[] }
  /** A coordinator's PR assignments, holds or submitted feedback changed (see listPrAssignments). */
  | { type: "assignments-changed" }
  /** A thread's browser page changed, opened (it had none) or closed (null). Not persisted. */
  | { type: "browser-updated"; threadId: string; state: BrowserState | null }
  | { type: "viewed-changed"; threadId: string; key: string; marked: boolean }
  /** A thread's change totals were counted again (and differ), or it no longer has any to show (null). Not persisted. */
  | { type: "changes-updated"; threadId: string; totals: ChangeTotals | null }
  /** The thread's side chat changed. It was discarded if empty, and `ended` says why when the user didn't close it. With `from`, the exchanges before that one are as they were, and left out. Not persisted. */
  | { type: "side-chat-updated"; threadId: string; exchanges: SideExchange[]; from?: number; ended?: string }
  /** Another of the thread's turns was recorded (see NimisApi.turnChanges). Not persisted. */
  | { type: "turn-changes-updated"; threadId: string }
  /**
   * The thread just started needing the user (see needsAttention): its turn finished or failed, a
   * tool call wants approval, or its snooze ended. For alerts (a sound, a bounce); the thread's state arrives as thread-updated.
   */
  | { type: "paired-attention"; threadId: string; machine: string; status: ThreadStatus; hidden?: boolean }
  | { type: "paired-clear"; threadId: string }
  /** `recap` is the notice about threads that weren't resumed, shown instead of the thread's own alert. */
  | { type: "thread-attention"; threadId: string; reason: AttentionReason; recap?: string }
  /** The voice input model started or finished downloading or loading, or failed. Not persisted. */
  | { type: "speech-updated"; state: SpeechState }
  /** A theme was added, changed, deleted or picked. Each window asks for what it shows (themeState). */
  | { type: "themes-changed" }
  /** The warning about low disk space came or went (see DiskSpace.warn). */
  | { type: "disk-warning-changed" }
  | { type: "settings-changed"; attention?: Pick<Settings, "routineUpdates">; hidePreview?: boolean }
  /** Automatic loading of HTTPS images in chat changed on this or another device. */
  | { type: "remote-images-enabled"; enabled: boolean }
  /** The shared switch changed. Auto-read itself is per device. */
  | { type: "read-aloud-enabled"; enabled: boolean }
  /** Read aloud's speech model started or finished downloading or loading, or failed. Not persisted. */
  | { type: "read-aloud-updated"; state: ReadAloudState }
  /** Show this thread: the user clicked its notification (desktop app only; not persisted). */
  | { type: "open-thread"; threadId: string }
  /** Remote access changed: turned on or off, a device paired or was revoked, a pairing code was used up. Never sent to remote devices. */
  | { type: "remote-access-updated"; state: RemoteAccessState }
  /** Initial HTTP stream registration, before any reconnects. */
  | { type: "events-connected" }
  /** The HTTP bridge lost its live connection. Privacy settings may be stale. */
  | { type: "events-disconnected" }
  /**
   * Not from the backend: the HTTP bridge (httpBridge.ts) gives this to its own listeners when its event
   * stream comes back after a drop (a phone waking up), since events sent meanwhile are lost. Anything
   * kept current from events loads again.
   */
  | { type: "resync" };

/**
 * The tasks a thread's session is running now: their ids, and how many of them count as activity,
 * split into sub-agents and the rest (background commands, workflows…). Housekeeping tasks, such as
 * watchers, don't count.
 */
export interface LiveTasks extends TaskCounts {
  taskIds: string[];
}

/** How many of a session's tasks count as activity: sub-agents, and other tasks such as background commands. */
export interface TaskCounts {
  subagents: number;
  otherTasks: number;
}

/** Where remote access listens: this Mac only (127.0.0.1), or its Tailscale address. Never every interface. */
export type RemoteBind = "localhost" | "tailnet";

/** A browser that paired with this nimis for remote access. */
export interface RemoteDevice {
  id: string;
  name: string;
  createdAt: number;
  /** When it last made a request, to the minute (pairing counts). */
  lastSeenAt: number;
}

export interface RemoteAccessPatch {
  enabled?: boolean;
  bind?: RemoteBind;
  port?: number;
}

/** Remote access as the Settings page shows it. */
export interface RemoteAccessState {
  enabled: boolean;
  bind: RemoteBind;
  port: number;
  /** Where it can be opened, while it's listening. */
  url: string | null;
  /** Why it isn't listening although it's on (no Tailscale address, the port is taken). */
  error: string | null;
  /** The one-time code a new device enters at /pair, while one is offered. */
  pairing: { code: string; expiresAt: number } | null;
  devices: RemoteDevice[];
  /** The voice shortcut's token, when one has been made (see NimisApi.createVoiceToken). */
  voice: { createdAt: number; lastUsedAt: number | null } | null;
  /** Even G2 glasses' token, when one has been made (see NimisApi.createGlassesToken). */
  glasses: { createdAt: number; lastUsedAt: number | null } | null;
  /** Dedicated Even Hub audio token. Never interchangeable with the Custom agent. */
  hub: { createdAt: number; lastUsedAt: number | null } | null;
  /** The id of the paired device that asked, when a paired device asked (never in events, which every device gets). */
  thisDevice?: string;
}

export type AttentionReason = "finished" | "failed" | "approval" | "snooze-ended" | "pr-conflict";

/** Building nimis from a branch to relaunch into it (see src/main/relaunch.ts). */
export type RelaunchState =
  | { status: "idle" }
  | { status: "building"; branch: string; step: string }
  | {
      status: "ready";
      branch: string;
      commit: string;
      subject: string;
      /** Binds Settings approval to the displayed package (see packageSeal.ts). */
      macSeal?: string;
      /** Why relaunching into it needs confirming (its code is older than the database, say), or null. */
      warning: string | null;
    }
  | { status: "failed"; branch: string; error: string }
  /** Quitting, to start the build once this app has exited. */
  | { status: "relaunching"; branch: string };

export interface RelaunchInfo {
  /** The code the app is running: the branch (null when detached) and commit. */
  running: { branch: string | null; commit: string };
  state: RelaunchState;
  /** When this app was started, if that was because an update to another version failed (see LAUNCH_ENV). */
  fellBackAt?: number;
}

/** How renaming every open thread went (see NimisApi.regenerateOpenTitles). */
export interface BulkTitleResult {
  renamed: number;
  failed: number;
  /** The first failure's message, or null if none failed. */
  error: string | null;
}

/** A piece of a search snippet: `match` marks the words the search found. */
export interface SnippetPart {
  text: string;
  match: boolean;
}

/** A message that matched a search: the user's, or Claude's own (not a sub-agent's). */
export interface SearchHit {
  /** The message's event, to open the thread at. */
  seq: number;
  at: number;
  from: "user" | "assistant";
  /** The text around the match, cut short with "…" at either end. */
  snippet: SnippetPart[];
}

/** A thread that matched a search. */
export interface SearchResult {
  threadId: string;
  /** Its title matched. */
  title: boolean;
  /** The refs of its links that matched (by ref or title). */
  links: string[];
  /** Its best matching messages, best first, a few at most. */
  hits: SearchHit[];
  /** How many of its messages matched, counting those not in `hits`, among the few hundred most recent matches across threads. */
  hitCount: number;
}

/** Whether the thread itself matched a search (its title or a link), not only its messages. */
export function threadMatched(result: Pick<SearchResult, "title" | "links">): boolean {
  return result.title || result.links.length > 0;
}

export interface ProviderCommand {
  name: string;
  description: string;
  argumentHint?: string;
  skill?: boolean;
}

/** The API the preload script exposes to the renderer as `window.nimis`. */
export interface NimisApi {
  listProjects(): Promise<Project[]>;
  /**
   * Adds a git repository as a project: the one at `path` (absolute, or starting with ~), or, without
   * one, the folder the user picks in the Mac's folder dialog. Null if they cancel the dialog.
   */
  addProject(path?: string): Promise<Project | null>;
  /** A page of the issues in the project's GitHub repository. `refresh` asks again even if it was just asked. */
  projectIssues(projectId: string, filter: IssueFilter, page?: { after?: string | null; refresh?: boolean }): Promise<IssuePage>;
  projectIssue(projectId: string, number: number): Promise<Issue>;
  updateProject(id: string, patch: ProjectPatch): Promise<Project>;
  removeProject(id: string): Promise<void>;
  toggleProjectCollapsed(id: string): Promise<void>;
  /** Puts the projects in the sidebar in this order. */
  reorderProjects(ids: string[]): Promise<void>;

  listThreads(projectId?: string): Promise<Thread[]>;
  /** Puts one project's threads in the sidebar in this order. */
  reorderThreads(projectId: string, ids: string[]): Promise<void>;
  createThread(input: CreateThreadInput): Promise<Thread>;
  /**
   * The Claude Code sessions started outside Nimis in the project's folder or its repository's worktrees
   * that aren't threads yet, the latest first. Only reads them. For projects on this computer.
   */
  listSessions(projectId: string): Promise<ImportableSession[]>;
  /** Makes a thread that carries on from a copy of one of those sessions, with its history. Runs nothing until the user sends a message. */
  importSession(projectId: string, sessionId: string): Promise<Thread>;
  /**
   * The private threads an earlier Nimis left, for this Mac's window to ask about. Until each is kept
   * (keepPrivateThread) or deleted (deleteThread), nothing else shows it: not the sidebar, search,
   * agents or paired devices.
   */
  listPrivateThreads(): Promise<PrivateThreads>;
  /** Makes a private thread an ordinary one that's hidden from the user's other computers. */
  keepPrivateThread(threadId: string): Promise<void>;
  manageAssistant(threadId: string, action: "enable" | "disable" | "reset" | "delete"): Promise<void>;
  /** Sets up the user's assistant (see Thread.assistant); there's only one. */
  createAssistant(input: CreateAssistantInput): Promise<Thread>;
  /** Where the assistant's home folder goes unless the user picks another: next to the worktrees folder. */
  assistantFolder(): Promise<string>;
  inspectReplyMemory(assistantId: string, threadId: string, seq: number): Promise<import("./memory").ReplyMemory | null>;
  getAssistantBrowserProfile(assistantId: string, primaryId: string): Promise<import("./assistantBrowser").AssistantBrowserSettings>;
  setAssistantBrowserProfile(assistantId: string, primaryId: string, revision: number, profile: import("./assistantBrowser").AssistantBrowserProfile): Promise<import("./assistantBrowser").AssistantBrowserSettings>;
  /** The full text the assistant gets, with the current Coding preset if its saved copy follows it. */
  getAssistantInstructions(assistantId: string): Promise<string | null>;
  /** The checklist and linked Macs' watches of the assistant whose thread this is. Read-only. */
  getAssistantTracking(threadId: string): Promise<import("./checklist").AssistantTracking>;
  dashboardDescription(target: import("./dashboardReview").ReviewTarget): Promise<import("./dashboardReview").Description>;
  /** The dashboard's saved items for threads on this computer. Read it again on "dashboard-changed". */
  getDashboard(): Promise<import("./dashboard").DashboardSnapshot>;
  /** The pairs of ready PRs Git finds a conflict between, as pairRevision has them. One that's missing may not have been checked. */
  readyConflicts(): Promise<string[]>;
  /** Answers a question or, with `replaces`, changes an answer. Saved before it's sent to the thread. `device` is the paired device's name, which remote access fills in, here and below. */
  answerDashboardItem(input: import("./dashboard").DashboardAnswerInput, device?: string): Promise<import("./dashboard").DashboardResult>;
  /** Tries again to send an answer that couldn't be (AnswerDelivery "unsent"). */
  resendDashboardAnswer(answerId: string): Promise<import("./dashboard").DashboardItem>;
  /** Puts away an outcome, suggestion or ready note, an answer that wasn't sent, or a change its thread never confirmed. */
  dismissDashboardItem(id: string, revision?: number): Promise<void>;
  /** Move an open result without answering or dismissing it. */
  organizeOutcome(id: string, revision: number, action: import("./dashboard").OutcomeAction): Promise<void>;
  /** Undoes a close from chat, with the thread's settling, or by dismissDashboardItem. */
  reopenDashboardItem(id: string): Promise<import("./dashboard").DashboardItem>;
  /** Starts a thread for a suggestion, or for an answer with no thread left to take it. */
  startDashboardItem(id: string, revision: number): Promise<Thread>;
  /** Sends the user's reply to a dashboard item to its thread, as their own message with the item quoted. */
  dashboardReply(threadId: string, input: import("./dashboardReview").ReplyInput): Promise<import("./dashboardReview").ReplySent>;
  /** How the thread's agent asks, or null to follow Settings.questionModes. */
  setQuestionMode(threadId: string, mode: import("./dashboard").QuestionMode | null): Promise<void>;
  /** An update of the Coding preset that the user hasn't compared with their edited copy, if there is one. */
  getAssistantPresetUpdate(assistantId: string): Promise<PresetUpdate | null>;
  /** Keeps the edited copy, having compared it with this version of the preset (CODING_PRESET_VERSION). */
  keepAssistantInstructions(assistantId: string, version: number): Promise<void>;
  getAssistantMemory(assistantId?: string, view?: "expanded"): Promise<import("./memory").Memory>;
  changeAssistantMemory(version: string, change: import("./memory").MemoryChange, assistantId?: string): Promise<import("./memory").Memory>;
  getAssistantPreferences(assistantId?: string): Promise<import("./assistantPreferences").AssistantPreferences>;
  changeAssistantPreference(revision: number, change: import("./assistantPreferences").PreferenceChange, assistantId?: string): Promise<import("./assistantPreferences").AssistantPreferences>;
  /**
   * Starts the assistant on a new session, with `model` (another provider's, to switch to it) or the
   * one it has. With automatic saving on, the current session is asked to update its notes first.
   * `presetVersion` is the Coding preset the page has (CODING_PRESET_VERSION), left out while its
   * update still waits to be compared with new instructions.
   */
  startNewSession(threadId: string, model?: string, instructions?: string, presetVersion?: number): Promise<void>;
  /** Sends a test notification to the ntfy topic in Settings (saved or not), to check it reaches the phone. */
  testNotification(topic: string, token: string): Promise<void>;
  /**
   * Sends the message. If the thread is busy it goes into the running turn, or waits in the queue if the turn
   * can't take it now or it's for `later`. On a linked computer's thread, false is the user's choice to steer, which
   * goes ahead of what waits in the queue. Left out, the usual rules apply.
   * The text can be empty when there are attachments. Preserve setup intent if uploads
   * finish after setup fails, so a follow-up can't start a turn on its own.
   */
  sendMessage(threadId: string, text: string, attachments?: AttachmentUpload[], duringSetup?: boolean, plainNames?: number[], later?: boolean): Promise<void>;
  /** Sends a message again that the agent never read (see `unread` on the "turn-end" and "error" events). If the thread is busy, it waits in the queue. */
  resendMessage(threadId: string, uuid: string): Promise<void>;
  /**
   * Starts copying a file too big to send inline (over MAX_INLINE_UPLOAD_BYTES) to nimis, `size`
   * bytes long, and returns its id. Send it with uploadChunk, then attach it as a StagedUpload, which
   * names it. One left untouched for a day is deleted. `threadId` is the thread or project it's for,
   * whose computer it's copied to.
   */
  startUpload(size: number, threadId: string | null | undefined): Promise<string>;
  /** Adds the next piece (at most UPLOAD_CHUNK_BYTES, as base64) of an upload, which starts at byte `offset`. */
  uploadChunk(id: string, offset: number, data: string): Promise<void>;
  /** Deletes an upload that won't be attached. Unknown ones are ignored. */
  cancelUpload(id: string): Promise<void>;
  getQueue(threadId: string): Promise<ThreadQueue>;
  /**
   * Opens a queued message in the editor named `editor` (`editing: true`, taking it over from any
   * other), closes it, or saves its text and attachments, which closes it. Only the editor holding it
   * can close or save. `attachments` replaces the message's: ones it already has, and new uploads.
   */
  updateQueuedMessage(id: string, patch: QueuedMessagePatch): Promise<void>;
  removeQueuedMessage(id: string): Promise<void>;
  /** Puts one thread's queued messages in this order. */
  reorderQueue(threadId: string, ids: string[]): Promise<void>;
  /** "steer" sends it into the running turn, which reads it after its current step; "now" stops the turn first. */
  sendQueuedMessage(id: string, how: QueueSend): Promise<void>;
  /**
   * Holds the thread's queue, even an empty one, until resumeQueue. The turn that's running carries on.
   * Returns the queue as it is then, since its next message can have gone just before.
   */
  pauseQueue(threadId: string): Promise<ThreadQueue>;
  /** Lets a paused queue send by itself again, starting now if the thread is free. */
  resumeQueue(threadId: string): Promise<void>;
  interruptThread(threadId: string, pauseQueue: boolean, seenThrough?: number): Promise<void>;
  setPermissionMode(threadId: string, mode: PermissionMode): Promise<void>;
  /** Takes effect from the session's next request, including mid-turn. */
  setEffort(threadId: string, effort: EffortLevel): Promise<void>;
  /** Switches the thread to another of its provider's models; a live session uses it from its next request. */
  setModel(threadId: string, model: string): Promise<void>;
  /** What the thread would run with on `provider`, to show before switchProvider. */
  previewProviderSwitch(threadId: string, provider: ProviderId): Promise<ProviderSwitchPreview>;
  /**
   * Continues an idle thread on another provider, in the same folder, branch and timeline. The next
   * message starts its session with a handoff, or takes the thread back if that can't start.
   */
  switchProvider(threadId: string, to: ProviderSwitch): Promise<void>;
  /**
   * What rollBack would do. `seq` is the last reply of the turn to go back to (see rollbackPoints), or a
   * rollback's own event to undo it.
   */
  previewRollback(threadId: string, seq: number): Promise<RollbackPreview>;
  /**
   * Puts an idle thread's files and conversation back to how they were at the end of an earlier turn, or
   * undoes the last rollback. Its branch and commits stay. If the conversation can't go back, or the folder
   * no longer has the preview's `state`, nothing changes.
   */
  rollBack(threadId: string, seq: number, state: string): Promise<void>;
  /** The thread's side chat so far (see src/main/sideChat.ts), empty without one. */
  sideChat(threadId: string): Promise<SideExchange[]>;
  /** Asks about the thread as it is now, without its session knowing. The answer comes in side-chat-updated events. */
  askSideChat(threadId: string, question: string): Promise<void>;
  /** Stops the answer being written, keeping what's there. */
  stopSideChat(threadId: string): Promise<void>;
  /** Discards the side chat, on every device showing it. */
  closeSideChat(threadId: string): Promise<void>;
  /** An empty title hands naming back to nimis, which generates a new one. */
  renameThread(threadId: string, title: string): Promise<void>;
  /** Generates a new title now, even for a thread you named, and lets nimis keep it current. */
  regenerateTitle(threadId: string): Promise<void>;
  /**
   * Generates a new title for every open (unsettled) thread, skipping names you set yourself. Resolves once
   * they're all done; calling it again meanwhile joins the run already going.
   */
  regenerateOpenTitles(): Promise<BulkTitleResult>;
  /** Threads whose title is being generated right now. */
  titlingThreads(): Promise<string[]>;
  /** Threads whose session is compacting its conversation right now. */
  compactingThreads(): Promise<string[]>;
  /** Marks the thread as done for now: stops its session and moves it to its project's settled threads. */
  settleThread(threadId: string): Promise<void>;
  /** Takes a thread back from the settled threads, to the top of its project. Sending it a message does too. */
  unsettleThread(threadId: string): Promise<void>;
  /**
   * Turns settling on its own once its PRs are done on or off for the thread. Matching
   * Settings.autoSettleMerged has it follow the setting again (Thread.autoSettle null).
   */
  setAutoSettle(threadId: string, on: boolean): Promise<void>;
  /**
   * Hides the thread from the user's other computers, or shows it there. Refused for an assistant, and
   * never offered to those computers. Hiding is always kept as the thread's own choice, so turning
   * Settings.hideFromComputers off later never shows a thread the user hid.
   */
  setHideFromComputers(threadId: string, hide: boolean): Promise<void>;
  /**
   * Hides a thread from its project's threads for `minutes`, in the Snoozed section, then brings it
   * back to the top. It keeps running meanwhile. Snoozing a snoozed thread again sets a new time.
   */
  snoozeThread(threadId: string, minutes: number): Promise<void>;
  /** Brings a snoozed thread back now, to the top of its project. Sending it a message does too. */
  unsnoozeThread(threadId: string): Promise<void>;
  /** Resolves with the branch it kept, if removing the worktree left a branch with unmerged commits, or one checked out elsewhere. */
  deleteThread(threadId: string, removeWorktree: boolean): Promise<{ keptBranch: string | null }>;
  composerCommands(threadId: string): Promise<ProviderCommand[]>;
  /** The thread's events, leaving out those the page already has. An older nimis answers with all of them, as a plain list. */
  getEvents(threadId: string, held: EventsHeld): Promise<EventsAnswer | StoredEvent[]>;
  getEvents(threadId: string): Promise<StoredEvent[]>;
  /** Threads whose title, links or messages match `query`, best first (see SearchResult). */
  searchThreads(query: string): Promise<SearchResult[]>;
  /**
   * An image saved for a thread, as a data: URL: one a tool call returned (a `ToolImage` of kind
   * "file") or one attached to a message. Null if it's gone.
   */
  toolImage(threadId: string, name: string): Promise<string | null>;
  /** The text a tool call returned, stored in the thread's event `seq`. */
  toolOutput(threadId: string, seq: number, toolId: string): Promise<string>;
  /**
   * Links an issue, PR or ticket to a thread: a GitHub URL, "owner/repo#12", "#12" (in the project's
   * GitHub repository), a Jira URL or a Jira key. Linking one that was removed brings it back.
   * Without a role, a new link is "implementing" and an existing one keeps its role.
   */
  addLink(threadId: string, target: string, role?: LinkRole): Promise<ThreadLink>;
  /** Removes a link. nimis won't link it again on its own; adding it by hand does. */
  removeLink(threadId: string, linkId: string): Promise<void>;
  setLinkRole(threadId: string, linkId: string, role: LinkRole): Promise<void>;
  setAutoReview(threadId: string, linkId: string, on: boolean): Promise<void>;
  setConflictResolution(threadId: string, linkId: string, on: boolean): Promise<void>;
  /**
   * What the dashboard needs besides the projects, threads and approvals. `looking` says the user is at
   * it now, which counts as a visit on every device (see DashboardLive.since).
   */
  dashboardLive(looking: boolean): Promise<import("./dashboardPage").DashboardLive>;
  /** The last thing the thread's own agent said, or the error that cut its turn off. Null if a message came after. */
  latestReply(threadId: string): Promise<import("./dashboardPage").LatestReply | null>;
  /** The user has looked at the thread, so it no longer needs their attention for what it last finished. */
  markThreadSeen(threadId: string, seen?: number | { attentionAt: number }): Promise<void>;
  pendingApprovals(): Promise<ApprovalRequest[]>;
  resolveApproval(id: string, allow: boolean, message?: string): Promise<void>;
  /**
   * Answers a pending AskUserQuestion call (see src/shared/questions.ts): question text → answer, for
   * every question it asks. To dismiss the questions instead, deny it with resolveApproval.
   */
  answerQuestion(id: string, answers: Record<string, string>): Promise<void>;
  /** The tasks running right now in each thread's session, by thread id; threads running none are left out. */
  liveTasks(): Promise<Record<string, LiveTasks>>;
  /** Stops one sub-agent (or other task) of the thread's session; the rest of the turn goes on. */
  stopTask(threadId: string, taskId: string): Promise<void>;
  /**
   * Moves the sub-agent the tool call started to the background, so the turn goes on without
   * waiting for it. Resolves false if it wasn't running in the foreground.
   */
  backgroundTask(threadId: string, toolUseId: string): Promise<boolean>;
  /**
   * Opens the thread's folder (its worktree, or the folder it runs in) in the editor or terminal chosen
   * in Settings, or in Finder (the file manager on Linux). Rejects if the folder is gone or the app couldn't be started.
   */
  openThreadIn(threadId: string, target: OpenTarget): Promise<void>;
  /** The operating system of the computer running Nimis (Node's `process.platform`), which its paired devices' pages can't tell. */
  hostPlatform(): Promise<string>;
  /** The ids of the terminals Settings offers for `terminal`: on Linux, only installed ones. */
  listTerminals(): Promise<string[]>;
  /** Opens a file attached to one of the thread's messages (its `path`) in its app. Refuses any other path. */
  openAttachment(threadId: string, path: string): Promise<void>;
  /** A file attached to one of the thread's messages (its `path`), as base64, for a device that can't open it on the Mac. Refuses any other path. */
  readAttachment(threadId: string, path: string): Promise<string>;
  /** A bounded UTF-8 prefix of a text attachment. */
  previewAttachment(threadId: string, path: string): Promise<import("./textPreview").TextPreview>;
  /**
   * A bounded UTF-8 prefix of a local text file a message links to (a file: URL), on the Mac or a
   * paired device. Refuses hidden, secret-looking, executable and symlinked files, anything outside
   * the home folder and the projects' and threads' folders, and ~/Library. `threadId` is the thread the
   * message is in, whose computer has the file.
   */
  previewLocalFile(url: string, threadId: string | null | undefined): Promise<import("./textPreview").TextPreview>;
  /**
   * A PNG, JPEG, GIF or WebP file as a data URL, from any path the user can read, on the computer the thread is
   * on. Relative paths use the thread's folder. Images inside linked HTML use file URLs with the same
   * location and link restrictions as previewLocalFile. Fails with why it can't be shown.
   */
  previewLocalImage(src: string | { linked: string }, threadId: string): Promise<string>;

  reviewCommits(id: string): Promise<{ sha: string; title: string }[]>;
  reviewList(id: string, source: string): Promise<ReviewList>;
  reviewFile(id: string, request: ReviewRequest): Promise<ReviewFile & { viewed: string | null; viewedMode?: string }>;
  viewedPaths(id: string): Promise<string[]>;
  setViewed(id: string, key: string, text: string | null, mode?: string): Promise<void>;

  /**
   * What the thread has changed in its worktree (or, for a thread without one of its own, the
   * checkout's uncommitted changes). Null when it has no folder to look at (still being set up, or gone).
   */
  getChanges(threadId: string): Promise<ThreadChanges | null>;
  /** The unified diff of one file listed by getChanges, in that section (`untracked` as listed: a path can be both a tracked change and an untracked file). */
  getFileDiff(threadId: string, section: ChangeSection, path: string, untracked: boolean): Promise<string>;
  /** What each of the thread's recent turns changed, newest first. reviewList and reviewFile read one's files (see turnSource). */
  turnChanges(threadId: string): Promise<TurnChanges[]>;
  /** The last counted change totals of each worktree thread, by thread id; threads not yet counted are left out. */
  changeTotals(): Promise<Record<string, ChangeTotals>>;
  /**
   * Commit & PR, step one: where the thread's branch stands and the commit message, PR title and body
   * the utility model wrote for it, for the user to edit. Rejects with why there's nothing to do (a
   * detached HEAD, the default branch, nothing to commit or push). With `write` false, only where the
   * branch stands, with the thread's title as the text and no utility model call.
   */
  draftCommitPr(threadId: string, write?: boolean): Promise<CommitPrDraft>;
  /** Commit & PR, step two: commits what's uncommitted, pushes the branch (never forced) and opens its PR unless it has one. Rejects with the git, hook or gh output when a step fails. */
  commitAndPr(threadId: string, request: CommitPrRequest): Promise<CommitPrResult>;

  /** The worktrees nimis made or looks after, by project (see DiskWorktree), without their sizes. */
  listDiskWorktrees(): Promise<DiskWorktree[]>;
  /**
   * How much disk Nimis uses for `scope`, from what's been measured. Starts measuring, in the background,
   * whatever in it hasn't been measured lately (or everything, with `refresh`); call again to see the
   * results while `total.measuring` is true. Measuring never deletes anything.
   */
  getStorage(scope: StorageScope, refresh?: boolean): Promise<StorageReport>;
  /**
   * How much disk one of the worktrees listDiskWorktrees lists takes, from getStorage's cache when it
   * was measured lately, unless `refresh`. Refuses any other path.
   */
  measureWorktree(path: string, refresh?: boolean): Promise<WorktreeSize>;
  /**
   * Removes a worktree no thread has, or a settled thread's (which keeps the thread, settled, with its
   * history). Refuses if that would lose work; a branch with commits that aren't merged, or checked out elsewhere, is kept, and
   * named in the result. `threadId` is the thread that has it, if one does.
   */
  removeDiskWorktree(path: string, threadId: string | null): Promise<{ keptBranch: string | null }>;
  /**
   * What builds left in the worktrees of this computer's threads, settled or not. Sizes are measured in
   * the background as in getStorage. Never includes a linked desktop's threads.
   */
  getBuildOutput(refresh?: boolean): Promise<BuildOutputThread[]>;
  /**
   * Deletes what builds left in the thread's worktree, keeping finished programs and what they
   * load, everything a build didn't make, and the thread as it is. Rejects, saying why, if the thread
   * or its folder is in use.
   */
  clearBuildOutput(threadId: string): Promise<{ freedBytes: number }>;
  /** The computer serving this window or paired phone. Cumulative CPU counters let each measure its own visible interval. */
  getComputerStats(): Promise<{
    disk: { free: number; total: number } | null;
    cpu: { idle: number; total: number } | null;
    ram: { free: number; total: number } | null;
  }>;
  /** The space left on the disk worktrees are on, or null if it can't be read. */
  getDiskSpace(): Promise<DiskSpace | null>;
  dismissDiskWarning(): Promise<void>;
  /** Tells git to forget the listed worktrees whose folders are gone. Branches are kept. */
  pruneMissingWorktrees(): Promise<PruneResult>;

  /** Each provider's plan usage as last reported; a provider none of whose sessions has reported any is left out. */
  buildQueue(): Promise<import("./buildQueue").BuildQueue>;
  controlBuild(action: import("./buildQueue").BuildAction): Promise<void>;
  getUsage(): Promise<ProviderUsage>;
  /** Usage history: the turns that finished at or after `since` (ms since the epoch), oldest first. */
  getUsageHistory(since: number): Promise<TurnUsage[]>;
  getCodexHistory(since: number): Promise<CodexHistory>;
  /** What each PR seen merged at or after `since` took, newest first. */
  getPrOutcomes(since: number): Promise<import("./prOutcomes").PrOutcome[]>;

  /** The thread's browser page, or null if it has none open. */
  getBrowser(threadId: string): Promise<BrowserState | null>;
  /** Navigates the thread's page (opening one if needed); resolves once loading has started. */
  navigateBrowser(threadId: string, navigation: BrowserNavigation): Promise<void>;
  /** Closes the thread's page. */
  closeBrowser(threadId: string): Promise<void>;
  /**
   * Shows the thread's page at this spot in the window, or hides it (null). Only hosts that draw the
   * page themselves ("native") use it; elsewhere it does nothing.
   */
  placeBrowser(threadId: string, rect: BrowserRect | null): Promise<void>;
  /** Sets how wide the thread's page lays out. */
  setBrowserViewport(threadId: string, viewport: BrowserViewport): Promise<void>;

  /** Every schedule, soonest next run first; paused and finished ones last. */
  listSchedules(): Promise<Schedule[]>;
  createSchedule(input: ScheduleInput): Promise<Schedule>;
  /** Changes what a schedule does or when; works out its next run again from now. */
  updateSchedule(id: string, input: ScheduleInput): Promise<Schedule>;
  /** Pausing skips its runs until it's resumed, which works out its next run from now. */
  setSchedulePaused(id: string, paused: boolean): Promise<Schedule>;
  deleteSchedule(id: string): Promise<void>;
  /** Runs it now, as if it had come due, leaving its next run as it was. Resolves with the thread it started or wrote to. */
  runScheduleNow(id: string): Promise<Thread>;

  respondDecision(response: import("./workDecision").DecisionResponse): Promise<void>;
  /** The PRs coordinators follow through (watched workers implementing them), for private feedback. */
  listPrAssignments(): Promise<PrAssignment[]>;
  getSettings(): Promise<Settings>;
  /** Whether each provider's agent is installed on the machine running nimis. */
  providerStatus(includeModels?: boolean): Promise<ProviderStatus[]>;
  updateSettings(patch: Partial<Settings>, base?: Partial<Settings>): Promise<Settings>;
  /**
   * Adds an account of a provider: a folder of its own, which the user signs in to with the provider's own
   * CLI (see accountSignIn). Nothing runs on it until checkAccount has seen who that is.
   */
  addAccount(provider: ProviderId, label: string): Promise<AccountKey>;
  updateAccount(key: AccountKey, patch: Partial<Pick<ProviderAccount, "label" | "automatic" | "off">>): Promise<void>;
  /** Forgets an added account and stops its threads. Its folder stays on disk, with its sign-in and sessions. */
  removeAccount(key: AccountKey): Promise<void>;
  accountSignIn(key: AccountKey): Promise<string>;
  /** Asks the provider who the account is signed in as, without a turn, and has it stay that. Throws if it can't be used. */
  checkAccount(key: AccountKey): Promise<AccountCheck>;
  /** The saved themes and what's picked. Remote access fills in `device`, the paired device asking. */
  themeState(device?: string): Promise<ThemeState>;
  /**
   * Picks the theme for every device without its own ("shared"), or for this paired device alone
   * ("device"; null follows the others again). Remote access fills in `device`.
   */
  chooseTheme(choice: ThemeChoice | null, where: "shared" | "device", device?: string): Promise<ThemeState>;
  /** Deletes a saved theme; what showed it goes back to the shared theme or the system's appearance. */
  deleteTheme(id: string): Promise<void>;
  /** A theme's background image as a data: URL, or null if nimis no longer has it. */
  themeImage(file: string): Promise<string | null>;
  /**
   * Puts an image (base64, within MAX_THEME_IMAGE_BYTES and MAX_THEME_IMAGE_SIDE) behind the theme `choice`, or
   * takes it away with null. For a built-in it makes a new theme with its colors and picks that, and so it does
   * for a paired device's own theme that's shown elsewhere too. Remote access fills in `device`.
   */
  setThemeImage(choice: ThemeChoice, data: string | null, device?: string): Promise<ThemeState>;

  /** Every template and worker role, global and per project. */
  listTemplates(): Promise<PromptTemplate[]>;
  reviewAssistantSettings(id: string): Promise<import("./assistantPreferences").AssistantSettingsPreview>;
  cancelAssistantSettings(id: string): Promise<void>;
  approveAssistantSettings(id: string, text: string, creationName?: string): Promise<void>;
  approveWorkerRole(approvalId: string, draft: TemplateInput): Promise<void>;
  createTemplate(input: TemplateInput): Promise<PromptTemplate>;
  updateTemplate(id: string, input: Partial<TemplateInput>): Promise<PromptTemplate>;
  deleteTemplate(id: string, expectedUpdatedAt?: number): Promise<void>;

  /** What updates removed while the user was using it, until they've read about it. */
  removedFeatures(): Promise<import("./removed").RemovedFeature[]>;
  dismissRemovedFeatures(features: import("./removed").RemovedFeature["feature"][]): Promise<void>;

  /** Running nimis from a branch; null where it isn't possible (the real-agent sandbox, or an app not run from a git checkout). */
  relaunchInfo(): Promise<RelaunchInfo | null>;
  /** Starts building `branch` from the remote; progress arrives as relaunch-updated events. */
  buildForRelaunch(branch: string): Promise<void>;
  /** Quits and starts the build that's ready. Rejects if it has a warning other than `confirmed`, the one the user agreed to. */
  relaunch(confirmed: string | null, macSeal?: string): Promise<void>;

  /** Where the speech model for voice input is. */
  speechState(): Promise<SpeechState>;
  /**
   * Starts getting the voice input model ready (downloading it the first time), so it's loaded by the
   * time the recording that's starting ends. Returns without waiting for that, but rejects at once if
   * voice input is off or whisper.cpp isn't installed.
   */
  prepareSpeech(): Promise<void>;
  /**
   * Transcribes a recording on this machine with the voice input model, waiting for it to be ready.
   * `audio` is base64 of 16 kHz mono 16-bit little-endian PCM (see encodePcm16). `context` names the
   * thread or project it's for, whose names (with Settings' vocabulary) help Whisper spell what's said.
   */
  transcribe(audio: string, context?: SpeechContext): Promise<string>;
  /** Where the speech model Read aloud speaks with is. */
  readAloudState(): Promise<ReadAloudState>;
  /**
   * Starts loading or extends the idle timeout. Returns without waiting, rejecting if Read aloud
   * is off. Periodic renewals skip a failed model until an explicit prepare or reading retries it.
   */
  prepareReadAloud(renew?: boolean): Promise<void>;
  /** One utility call shared across devices for the latest live assistant reply. */
  spokenBrief(threadId: string, seq: number): Promise<string | null>;
  /**
   * Speaks `text` (plain text, a sentence or a few; see speakable.ts) with `voice`, on this machine,
   * waiting for the model to be ready. Answers with base64 of a WAV file. `reading` names what it's
   * part of, as "<page>/<reading>": a call for another reading from the same page cancels that page's
   * calls still waiting or being spoken for the others, so a reading that was stopped or replaced
   * doesn't hold up the next. Other pages' (another device's) readings carry on.
   */
  readAloud(text: string, voice: ReadAloudVoice, reading: string): Promise<string>;
  /** Remote access from a phone or another computer (see src/main/remote.ts). Not available to remote devices themselves. */
  desktop(action: import("./desktop").DesktopAction): Promise<import("./desktop").DesktopResponse>;
  getRemoteAccess(): Promise<RemoteAccessState>;
  /** Turns remote access on or off, or changes where it listens; the server restarts as needed. */
  updateRemoteAccess(patch: RemoteAccessPatch): Promise<RemoteAccessState>;
  /** Shows a new one-time pairing code, replacing any earlier one. */
  startRemotePairing(): Promise<RemoteAccessState>;
  /** Signs a paired device out (or every one, with null), closing its connections now. */
  revokeRemoteDevice(id: string | null): Promise<RemoteAccessState>;
  /**
   * Makes the token a voice shortcut (Siri's) sends its dictation to the assistant with, over remote
   * access (POST /voice), replacing any earlier one. It's returned this once; nimis keeps only its hash.
   */
  createVoiceToken(): Promise<{ token: string; state: RemoteAccessState }>;
  /** Turns the voice shortcut's token off. */
  revokeVoiceToken(): Promise<RemoteAccessState>;
  /**
   * Makes the token Even G2 glasses' Custom agent asks the assistant with, over remote access (the
   * chat completions endpoint under /even), replacing any earlier one. It's returned this once.
   */
  createGlassesToken(): Promise<{ token: string; state: RemoteAccessState }>;
  /** Turns the glasses' token off. */
  revokeGlassesToken(): Promise<RemoteAccessState>;
  createHubToken(): Promise<{ token: string; state: RemoteAccessState }>;
  revokeHubToken(): Promise<RemoteAccessState>;

  /** The main process's and the machine's numbers since the last call, for the performance monitor. */
  perfStats(): Promise<MainPerfStats>;
  /**
   * Records a Chromium trace of the whole app (every process) for `seconds`, saves it and shows it in
   * Finder, resolving with its path: a paired device gets only that. Open it in https://ui.perfetto.dev.
   * Only the Electron app can, one at a time.
   */
  recordPerfTrace(seconds: number): Promise<string>;

  onEvent(listener: (event: BackendEvent) => void): () => void;
}

/** The text blocks of a reply, joined by `separator`; "" for any other event. */
export function replyText(event: ThreadEvent | null | undefined, separator = "\n"): string {
  if (event?.kind !== "reply") return "";
  return event.blocks.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join(separator);
}

/** The image formats the timeline shows (raster only: no SVG), and the extension nimis saves each as. */
export const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

export function isShownImageType(mediaType: unknown): mediaType is string {
  return typeof mediaType === "string" && Object.hasOwn(IMAGE_EXTENSIONS, mediaType);
}

/**
 * An image a tool returned, as the timeline shows it: inline, for events stored with their image
 * data (before nimis kept images out of the database), or a file nimis saved for the thread, which
 * `NimisApi.toolImage` reads.
 */
export type ToolImage = { kind: "inline"; url: string } | { kind: "file"; threadId: string; name: string };

/** A stored tool result's images as the timeline shows them: files nimis saved, or inline data (older events). */
export function toolResultImages(result: Pick<ToolResult, "images">, threadId: string): ToolImage[] {
  return (result.images ?? []).flatMap((image): ToolImage[] =>
    image.file ? [{ kind: "file", threadId, name: image.file }] : image.data ? [{ kind: "inline", url: `data:${image.mediaType};base64,${image.data}` }] : [],
  );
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

/** The message that has Claude Code compact the conversation, as typing it in the terminal would. */
export const COMPACT_COMMAND = "/compact";

/** Whether text starts with /compact, whoever wrote it. */
export const startsWithCompact = (text: string) => /^\/compact(\s|$)/.test(text.trim());

/**
 * Whether a message is Claude Code's /compact command, with or without instructions for the summary after it.
 * One another thread wrote never is: only the user and Nimis's own compact action can compact. Takes the
 * message as it's stored, before anything (attached files, say) is added after its sender note.
 */
export function isCompactCommand(text: string | null | undefined): boolean {
  return !!text && startsWithCompact(text) && !parseSenderNote(text.trim());
}

/** Whether a message reads as a slash command ("/review", "/plugin:cmd args"), not a path like "/Users/me/app.ts". */
export function isSlashCommand(text: string): boolean {
  return /^\/[\w:-]+(\s|$)/.test(text);
}

/** Validate a recognized compact command before sending or saving an edit. */
export function checkCompactArguments(trimmed: string, provider: ProviderId, files: boolean): void {
  if (files) throw new Error("Remove attachments before compacting.");
  if (provider === "codex" && trimmed !== COMPACT_COMMAND) throw new Error("Codex takes /compact without instructions. Send your instructions separately.");
}

/** Check again on send, including the touch send button and restored drafts. */
export function checkCommand(text: string, provider: ProviderId, session: boolean, files: boolean) {
  const trimmed = text.trim();
  if (/^\/(model|clear)(?:\s|$)/.test(trimmed)) {
    throw new Error("Select the command in the / menu on the owning computer. New sessions are available only for an idle assistant.");
  }
  if (!isCompactCommand(trimmed)) return;
  if (!session) throw new Error("Start the conversation before compacting it.");
  checkCompactArguments(trimmed, provider, files);
}
