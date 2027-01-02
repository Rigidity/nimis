import type { ApprovalRequest, Project, Thread, RelaunchInfo, Settings, StoredEvent } from "./types";
import type { CallOutcome, ComputerSettings, PairedCall, PairedFetch } from "./pairedCalls";
import type { PrAssignment } from "./workDecision";

/** The longest message, denial reason or answer an agent sends to a paired desktop. */
export const PAIRED_TEXT_MAX = 32000;
export const LINKED_ANSWER_UNCONFIRMED = "Couldn’t confirm the answer. Check the owning computer before sending again.";

export interface DesktopJob {
  activity?: { updatedAt: number; tasks: number; decisions: number };
  device: string;
  title: string;
  closed?: boolean;
  id: string;
  owner: string;
  project: string;
  reason: string;
  status: string;
  thread?: string;
  result?: string;
  pending?: string;
  error?: string;
}
/** A live question from the owning computer. The draft ID lasts for the pairing, the receipt for the current grant and wording. */
export type LinkedQuestion = Pick<import("./dashboard").QuestionItem,
  "id" | "revision" | "body" | "threadTitle" | "projectName" | "createdAt" | "stage" | "outdated" | "pr"> & { receipt: string; unanswered?: boolean };

export interface LinkedReady {
  readyAt?: number;
  missingBase?: boolean;
  noChecks?: boolean;
  reviewRequired?: boolean;
  snoozed?: boolean;
  ref: string;
  title: string;
  threadId: string;
  below: number | null;
  into?: string;
  note?: import("./dashboard").ReadyBody;
  /** Only on controlling links. Identifies this revision under this grant. */
  dismiss?: string;
}

export interface DesktopState {
  /** Human dashboard only, including a paired phone without access to the full directory. */
  questions?: LinkedQuestion[];
  /** Absent while offline, on an older version or without thread sharing. */
  readyPrs?: LinkedReady[];
  /** A worker here owns these decisions, including any blocked or dismissed PRs. */
  readyElsewhere?: string[];
  /** All marks and dismissals this peer owns, including blocked ones. */
  electedReviews?: string[];
  /** Known lower PRs awaiting a fresh stack listing after contact was lost. */
  missingStackBases?: string[];
  /** While checking a receipt, distinguish a fresh unchanged directory from a cached one. */
  dashboardRead?: number;
  readyBases?: string[];
  /** Per-device views. The top-level peer fields support the original two-Mac API. */
  peers?: DesktopState[];
  name?: string;
  localName?: string;
  group?: boolean;
  migrated?: boolean;
  checkRemovals?: string[];
  inviteId?: string;
  pending?: { name: string; fingerprint: string };
  joining?: string;
  lastUsed?: Record<string, string>;
  sharing?: ThreadAccess;
  peerSharing?: ThreadAccess;
  directory?: DesktopDirectory;
  /** Which copy of its directory this is, a new one whenever that's replaced; see the state action. */
  directoryKey?: string;
  /** While offline: the titles of its ordinary threads from its last directory, which chips name. */
  known?: { id: string; title: string }[];
  lan: { enabled: boolean; discovery: boolean; addresses: string[]; discovered: string[]; error?: string; manual?: string };
  rolling?: RollingUpdate;
  inviteExpires?: number;
  trustId?: string;
  path?: string;
  id: string;
  url?: string;
  device?: string;
  online: boolean;
  error?: string;
  features: string[];
  jobs: DesktopJob[];
  projects: (Pick<Project, "name" | "id" | "githubRepo"> & { work: { id: string; title: string; refs: string[] }[] })[];
}
export interface DesktopView {
  projects: Project[];
  threads: Thread[];
  approvals: ApprovalRequest[];
  /** PR assignments. An older peer may send its tracked work here, which the thread skips. */
  work: PrAssignment[];
}
export interface RollingUpdate {
  completed?: string[];
  id: string;
  device: string;
  revision: string;
  boot: string;
  commit?: string;
}
export interface DesktopUpdate {
  launchId?: string;
  info: RelaunchInfo | null;
  boot: string;
  previous?: string;
  expected?: string;
  failed?: string;
}
export interface RoleReviewData {
  projects: Project[];
  previous?: import("./templates").PromptTemplate;
  providers: Readonly<Settings["providers"]>;
}

export interface DesktopResponse {
  assistantReview?: import("./assistantPreferences").AssistantSettingsPreview;
  roleReview?: RoleReviewData;
  answerDelivery?: import("./dashboard").AnswerDelivery;
  sent?: import("./dashboardReview").ReplySent;
  missingThread?: true;
  /** A `fetch`'s answer. */
  value?: unknown;
  /** A `call`'s, which can still be running on its computer. The page only sees how it ended. */
  outcome?: CallOutcome;
  /** It isn't known whether a `call` was carried out: contact was lost, or the thread's computer restarted. */
  unconfirmed?: true;
  directory?: DesktopDirectory;
  conversation?: DesktopConversation;
  changes?: import("./types").ThreadChanges | null;
  turn?: import("./types").ReviewList;
  diff?: string;
  created?: string;
  queue?: import("./types").ThreadQueue;
  state?: DesktopState;
  invite?: string;
  trustId?: string;
  view?: DesktopView;
  events?: StoredEvent[];
  update?: DesktopUpdate;
}
export type DesktopAction =
  | {op:"review";id:string;input:import("./dashboardReview").ReplyInput}
  | { op: "approve"; fingerprint: string }
  | { op: "reconnect"; trustId: string; manual?: string }
  | { op: "sharing"; trustId: string; access: ThreadAccess }
  | { op: "thread"; device: string; trustId: string; grant: string; request: DesktopRequest }
  | { op: "revoke"; trustId: string }
  /** `have` lists the directoryKeys of the directories the asker holds, which come back without the directory. */
  | { op: "state"; have?: string[]; checkingReceipts?: boolean }
  | { op: "view"; device: string; trustId: string }
  | { op: "answerLinked"; device: string; trustId: string; answer: {
      receipt: string; response: { choice: string | null; note: string };
    } }
  | { op: "dismissReady"; device: string; trustId: string; dismiss: string }
  | { op: "endRolling"; id: string }
  | { op: "lan"; enabled: boolean; discovery: boolean; manual?: string }
  | { op: "invite"; local: string; remote: string; address?: string }
  | { op: "pair"; invite: string; address?: string }
  | { op: "cancel"; id: string }
  | {
      op: "human";
      grant?: string;
      trustId: string;
      device: string;
      method: "resolveApproval" | "answerQuestion" | "respondDecision" | "getEvents"
        | "reviewAssistantSettings" | "cancelAssistantSettings" | "approveAssistantSettings" | "reviewWorkerRole" | "approveWorkerRole";
      args: unknown[];
    }
  | {
      op: "update";
      trustId?: string;
      device: string;
      action: "health" | "build" | "launch";
      rolling?: boolean;
      launchId?: string;
      revision?: string;
      approved?: RelaunchInfo;
      boot?: string;
    };

// Only human clients receive this directory. Keep it out of assignment sync and MCP.
export type ThreadAccess = "legacy" | "off" | "view" | "control";
export type SidebarAction =
  | { action: "rename"; title: string }
  | { action: "snooze"; minutes: number }
  | { action: "autoSettle"; enabled: boolean }
  | { action: "unsnooze" | "settle" | "unsettle" | "regenerate" };

export interface DesktopDirectory extends Omit<DesktopView, "work"> {
  dashboard?: {snapshot: import("./dashboard").DashboardSnapshot; live: import("./dashboardPage").DashboardLive};
  questions?: LinkedQuestion[];
  /** Older hosts omit sidebar. View-only hosts omit mutation revisions. */
  sidebar?: {
    revisions?: Record<string, string>;
    totals: Record<string, import("./types").ChangeTotals>;
    titling: string[];
    settings: Pick<import("./types").Settings, "autoSettleMerged"> & { cleanUpSettled: boolean; cleanUpSettledAfterHours: number };
  };
  tasks: Record<string, import("./types").TaskCounts>;
  /** Pending Codex MCP form requests by thread, which aren't approvals. Older desktops omit it. */
  forms?: Record<string, string[]>;
  grant: string;
  control: boolean;
  dismissed?: Record<string, string>;
  hidePreviews?: boolean;
  wakes?: Record<string, string>;
  /** `projects` holds the resolved defaults of projects with their own (see newThreadDefaults). Older desktops omit it. */
  defaults: { model: string; mode: string; legacyPermissions?: boolean; effort: string; revision: string; projects?: Record<string, { model: string; mode: string; legacyPermissions?: boolean; effort: string; workspace: "worktree" | "local" }> };
}
export interface DesktopConversation {
  /** The owning desktop accepts plain names with a draft. */
  acceptsPlainNames?: true;
  /** Older owners only understand interrupt, which also pauses the queue. */
  canStopTurn?: true;
  /** The owner can pause the queue while the turn runs, and resume it then too. */
  canPauseQueue?: true;
  legacyPermissions?: boolean;
  legacyPolicyChange?: boolean;
  /** Owner-issued read receipt for a completed assistant reply without an inbox timestamp. */
  replyReceipt?: string;
  thread: Thread;
  wake?: string;
  approvals: ApprovalRequest[];
  partial: string | null;
  tasks: string[];
  queue: import("./types").ThreadQueue;
  delivery: "send" | "queue" | null;
  canSteer: boolean;
  revision: string;
  more: boolean;
  /** What its recent turns changed (see NimisApi.turnChanges). A Mac on an older version doesn't say, and can't be asked for one's changes. */
  turns?: import("./types").TurnChanges[];
  /** What else the thread's page shows. Only computers with PAIRED_CALLS_FEATURE send it. */
  page?: DesktopThreadPage;
}

/** What a thread's page gets from its own computer besides the conversation. */
export interface DesktopThreadPage {
  /** What the owner's operating system calls itself (see NimisApi.hostPlatform). */
  platform: string;
  compacting: boolean;
  tasks: import("./types").LiveTasks | null;
  totals: import("./types").ChangeTotals | null;
  /** Changes whenever the side chat does, for asking for it again. Null while it's empty, and where it isn't shared. */
  sideChat: string | null;
  /** Null without control too. */
  browser: import("./types").BrowserState | null;
  /** Only VIEW_SETTINGS when the thread is shared to view. */
  settings: Partial<ComputerSettings>;
  /** The plan usage of the thread's account, under its provider's name, with control. */
  usage: import("./types").ProviderUsage;
}
export type DesktopRequest =
  | { kind: "read"; id: string; after: number }
  /** With `turn` (one of DesktopConversation.turns), what that turn changed instead. */
  | { kind: "changes"; id: string; turn?: number }
  | { kind: "diff"; id: string; section: import("./types").ChangeSection; path: string; untracked: boolean; turn?: number }
  | { kind: "dismiss"; id: string; approval: string; wake?: string }
  | { kind: "seen"; id: string; at: number | string; wake?: string }
  /** One of the thread page's calls (see PAIRED_CALLS). `id` is the thread it's about, or the project for a new one, and isn't repeated in `args`. */
  | { kind: "fetch"; id: string; call: PairedFetch; args: unknown[] }
  | { kind: "call"; id: string; operation: string; call: PairedCall; args: unknown[]; /** The arguments instead, as JSON, when they're too long for a request (see startUpload). */ upload?: string }
  /** How a call this computer sent stands (see CallOutcome). */
  | { kind: "outcome"; id: string; operation: string }
  | ({ operation: string; revision: string; id: string } & (
      | { kind: "sidebar"; command: SidebarAction }
      | { kind: "create"; text: string; workspace: "worktree" | "local" }
      | { kind: "replyReady"; mark: string; text: string }
      | { kind: "send" | "queue" | "steer"; text: string; plainNames?: number[] }
      /** Only a computer that marks messages as unread is asked to. */
      | { kind: "resend"; uuid: string }
      /** `pause` answers with the queue as it is then (see NimisApi.pauseQueue). */
      | { kind: "interrupt" | "stopTurn" | "pause" | "resume" }
    ));

/** What a paired watch of finished, failed or stopped hears differently from a local one (see Desktops.pairedWatchNews). */
export const PAIRED_TURN_NEWS = "On a paired desktop, finished news also covers a stop, and turns on other watch news are skipped.";

export function desktopName(state: Pick<DesktopState, "url" | "device" | "name">) {
  if (state.name) return state.name + " · " + state.device?.slice(0, 8);
  return state.url?.startsWith("https://") ? state.url.slice(8).split(".")[0] : "Computer " + state.device?.slice(0, 8);
}

/** The keys of the linked Macs' directories in `state`, which needn't be sent again. */
export const heldDirectories = (state: DesktopState | undefined) =>
  (state?.peers ?? []).flatMap((p) => (p.directory && p.directoryKey ? [p.directoryKey] : []));

/** `next` with the directories that were left out because `had` holds them (see heldDirectories) put back. */
export function withDirectories(had: DesktopState | undefined, next: DesktopState | undefined): DesktopState | undefined {
  if (!next?.peers?.length) return next;
  const held = new Map(had?.peers?.map((p) => [p.directoryKey, p.directory]));
  const peers = next.peers.map((p) => {
    if (!p.directoryKey || p.directory) return p;
    const directory = held.get(p.directoryKey);
    return { ...p, directory, questions: directory?.questions };
  });
  // The top level repeats the first Mac's fields.
  return { ...next, peers, directory: peers[0].directory, questions: peers[0].questions };
}
