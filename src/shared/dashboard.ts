// The dashboard: what agents ask or tell the user without stopping their thread, and what the user
// answers. Nimis derives the rest of the page (stopped threads, progress, merges) from live state. An item
// is never permission for anything, and one without an answer never counts as a yes.

import { CHECKS_LABEL, CONFLICTS_LABEL, REVIEW_LABEL, unresolvedLabel } from "./links";
import type { PrStatus, Settings, Thread, ThreadLink } from "./types";
import { prIdentity } from "./workDecision";

/** What an agent does with a question: stop until it's answered, put it on the dashboard and carry on, or also make cheap choices itself for now. */
export const QUESTION_MODES = ["ask", "dashboard", "decide"] as const;
export type QuestionMode = (typeof QUESTION_MODES)[number];

/** Settings.questionModes: for the assistant and threads agents start, and for threads the user starts. */
export interface QuestionModes {
  agents: QuestionMode;
  own: QuestionMode;
}
export const DEFAULT_QUESTION_MODES: QuestionModes = { agents: "decide", own: "ask" };

/** How the user wants a thread to ask: its own choice, else the setting's for who started it. */
export const chosenQuestionMode = (thread: Pick<Thread, "questionMode" | "startedByAgent">, settings: Pick<Settings, "questionModes">): QuestionMode =>
  thread.questionMode ?? settings.questionModes[thread.startedByAgent ? "agents" : "own"];

/** How a thread asks now. In Plan mode it always stops and asks. */
export const questionMode = (thread: Pick<Thread, "questionMode" | "startedByAgent" | "permissionMode">, settings: Pick<Settings, "questionModes">): QuestionMode =>
  thread.permissionMode === "plan" ? "ask" : chosenQuestionMode(thread, settings);

/** Longest texts, in characters. */
export const DASHBOARD_LIMITS = {
  question: 160, context: 600, label: 60, consequence: 160, why: 200, held: 160, cost: 200,
  reply: 600, alt: 600, title: 120, outcome: 4000, note: 500, prompt: 4000, answer: 4000,
} as const;

export interface DashboardOption {
  /** Unique among the item's options, ignoring case. Answers name it. */
  label: string;
  /** What picking it means for the user. */
  consequence: string;
}

/** What a choice made for now costs to change, and when that gets worse. */
export interface DecidedForNow {
  /** What changing it takes now. */
  costNow: string;
  /** What it takes once `until` has happened. Null exactly when that's "never". */
  costLater: string | null;
  /** What makes it expensive. Nimis sees only a merge (of the item's PR). */
  until: "merge" | "release" | "step" | "never";
  /** For a release or step, which only the agent can tell: whether it's about to happen, or has. */
  reached: "soon" | "hard" | null;
  /** The step, with `until: "step"`. */
  step: string | null;
  /** What relies on the choice, each with a name to show. */
  reliedOnBy: { label: string; threadId?: string; pr?: string }[];
  /** The agent says the user told it to decide, where the thread's mode wouldn't let it. */
  instructed: boolean;
}

export interface QuestionBody {
  kind: "question";
  question: string;
  /** Why it came up, readable without the conversation. */
  context: string;
  /** What the agent answers to what the user wrote instead of choosing, once it asks again. */
  reply?: string | null;
  /** Empty for a native question without any, which takes only the user's own words. */
  options: DashboardOption[];
  /** Several can be picked. Only in items saved before native questions stayed in their thread. */
  multiSelect?: true;
  /** The label of the option the agent recommends, with the reason. With `decided`, the one it chose. Null for a native question, which has none. */
  recommended: string | null;
  why: string | null;
  /** What waits for the answer. Null when decided for now. */
  held: string | null;
  /** What carries on meanwhile. */
  carryingOn: string | null;
  /** Set when the agent chose for now, null while it waits for the user. */
  decided: DecidedForNow | null;
}

/** An agent's note that marks a PR ready for the user, or (`notReady`) says why it isn't. The dashboard lists no PR as ready without one. */
export interface ReadyBody {
  kind: "ready";
  changed: string | null;
  tested: string | null;
  lookClosely: string | null;
  notReady: string | null;
  /**
   * The commit a clean independent review covers and that was tested, given on its own because CI may still run. The note
   * counts only while GitHub has the PR at it, with checks unless there's no CI (see reviewGap). Missing in older notes.
   */
  reviewedHead?: string;
  /** The agent checked that the repository has no CI, so having no checks isn't waiting for them. */
  noCi?: true;
  /** What the whole stack it's in does, as given at `at`. The last one given for any of a stack's PRs is the stack's title on the page. */
  stack?: { title: string; at: number };
}

export type OutcomeAction = "save" | "restore" | "try" | "ready";

/** Something an agent finished or found out, in Markdown, to be read here instead of in its thread. */
export interface OutcomeBody {
  kind: "outcome";
  /** What can be tried. The group is local to the project. */
  experience?: {
    kind: "playtest" | "demo" | "listen" | "preview";
    seconds?: number;
    group?: string;
    combined?: boolean;
  };
  /** Only the user sets these. Saving keeps the result open indefinitely. */
  saved?: true;
  movedToTry?: true;
  /** The complete messages offered to the user. Absent on older results. */
  choices?: string[];
  title: string;
  text: string;
}

/** More work an agent suggests. Not started until the user says so. */
export interface SuggestionBody {
  kind: "suggestion";
  title: string;
  why: string;
  /** What a thread started from it is told. */
  prompt: string;
}

export type DashboardBody = QuestionBody | ReadyBody | OutcomeBody | SuggestionBody;
export type DashboardKind = DashboardBody["kind"];

/**
 * - open: on the user.
 * - asked-back: the user asked something back, and it's on the agent.
 * - changing: the user changed a choice made for now, and the thread is redoing it.
 * - closed: see DashboardItem.closed.
 */
export type DashboardState = "open" | "asked-back" | "changing" | "closed";

export type DashboardCloseReason =
  /** The user answered it, or kept the choice, on a card. */
  | "answered" | "kept"
  /** The agent finished redoing a choice the user changed. */
  | "changed"
  /** The agent says the user answered in chat. `note` quotes them. */
  | "chat"
  /** The agent took it back. `note` says why. */
  | "withdrawn"
  /** The user read an outcome, put something away (see dismissDashboardItem), or started a suggestion. */
  | "dismissed" | "started"
  /** Never answered, long after its PR merged or its thread settled. The choice stands as the agent's own, not as approved. */
  | "unreviewed"
  /** The user settled its thread. */
  | "settled";

/**
 * Where an answer is. `saved`: waits for the thread to be able to take it (its work was stopped, say).
 * `queued`: in the thread's queue. `sent`: the thread has it. `quiet`: kept without a turn of its own,
 * so the thread hears with its next message. `unsent`: needs the user, and `problem` says why.
 */
export type AnswerDelivery = "saved" | "queued" | "sent" | "quiet" | "unsent";

export interface DashboardAnswer {
  id: string;
  itemId: string;
  /** The item's revision it was for. */
  revision: number;
  /** `ask-back`: a question back, not an answer. `chat`: from the conversation, as the agent quoted it. */
  kind: "answer" | "keep" | "change" | "ask-back" | "chat";
  /** The option's label (several joined with ", " for a multiSelect), or null for an answer in the user's own words. */
  choice: string | null;
  /** The user's own words, or "". */
  note: string;
  /** The paired device it came from, or null for this computer. */
  device: string | null;
  /** The page it came from (see DashboardSender), so that page can say "you". */
  client: string | null;
  /** The answer it replaced. */
  replaces: string | null;
  at: number;
  delivery: AnswerDelivery;
  /** A coordinating thread holding the answer for its original worker. Display only. */
  queuedOn?: string;
  /** Why it isn't sent, for the user. */
  problem: string | null;
  /** The message that carried it. Several answers can share one. */
  messageId: string | null;
}

/** One of the user's answers as the message that carries it to a thread records it. The question is an agent's words, `answer` the user's. */
export interface DashboardReply {
  answerId: string;
  itemId: string;
  kind: DashboardAnswer["kind"];
  question: string;
  answer: string;
}

/** How hard a choice made for now is to change: still cheap, about to get harder (GitHub shows its PR can merge), or harder already. */
export type ChoiceStage = "cheap" | "soon" | "hard";

/** A saved image in the originating thread. A null option illustrates the question or result. */
export interface QuestionImage {
  file: string;
  alt: string;
  option: string | null;
  /** The other threads whose files it was copied from, or "unknown" for a worktree nobody has now. Linked computers
   * don't get one from a hidden thread, and are never sent this. */
  from?: string[];
}

/** Stands in QuestionImage.from for a thread that can't be told any more. */
export const UNKNOWN_OWNER = "unknown";

export interface DashboardItem<B extends DashboardBody = DashboardBody> {
  /** On the owner's dashboard, for work started from a linked computer. */
  linkedOrigin?: true;
  id: string;
  body: B;
  /** Shared with visible items on controlling dashboards. Keep out of the question text. */
  images?: QuestionImage[];
  state: DashboardState;
  /** Goes up each time the agent rewords it. An answer names the one it was written for. */
  revision: number;
  /** The thread that asked, or null once it's deleted. The names stay. */
  threadId: string | null;
  threadTitle: string;
  projectId: string | null;
  projectName: string;
  /** The thread coordinating it, if another one is. */
  leadId: string | null;
  /** The PR it's about, as owner/repo#12. */
  pr: string | null;
  /** The tool call it came from in the thread, for showing it there: ask_user, or the native question it replaced. */
  toolUseId: string | null;
  /** For a choice made for now. */
  stage: ChoiceStage | null;
  /** Why it may be out of date, or null. */
  outdated: string | null;
  /** Being changed, but the thread finished without confirming it. */
  unconfirmed: boolean;
  /** The latest answer or question back. */
  answer: DashboardAnswer | null;
  closed: { at: number; reason: DashboardCloseReason; note: string | null } | null;
  createdAt: number;
  /** When its wording last changed. */
  updatedAt: number;
}

export type ReadyNote = DashboardItem<ReadyBody>;

/** Each PR's note, by prIdentity. */
export function notesByPr(items: readonly DashboardItem[]): Map<string, ReadyNote> {
  const notes = new Map<string, ReadyNote>();
  for (const item of items) {
    const key = item.state === "open" && item.body.kind === "ready" && item.pr && prIdentity(item.pr);
    if (key) notes.set(key, item as ReadyNote);
  }
  return notes;
}

export type QuestionItem = DashboardItem<QuestionBody>;
export const isQuestion = (item: DashboardItem): item is QuestionItem => item.body.kind === "question";

export interface DashboardSnapshot {
  /** PRs the user took off this list. A new mark brings one back. */
  dismissed?: string[];
  /** Open copies of PRs already seen merged, shared with the sidebar count. */
  stale?: string[];
  actions?: import("./dashboardReview").DashboardAction[];
  /** Last delivered Ship correction by PR, to invalidate older previews. */
  edits?: Record<string, string>;
  /** Everything not closed, oldest first. */
  items: DashboardItem[];
  /** Closed ones, newest first, up to MAX_CLOSED_SHOWN and any older ones whose answer their thread hasn't got. */
  closed: DashboardItem[];
}

export const MAX_CLOSED_SHOWN = 100;

/** Who sends an answer: `client` is a random id the page keeps. Nimis adds the paired device's name itself. */
export interface DashboardSender {
  client?: string;
}

export interface DashboardAnswerInput extends DashboardSender {
  id: string;
  revision: number;
  /** An option's label (several joined with ", " for a multiSelect), or null with `note` for the user's own words. */
  choice: string | null;
  note?: string;
  /** The answer this changes (DashboardItem.answer.id). Without it, only an item nobody has answered takes one. */
  replaces?: string;
}

/**
 * `done`: saved, and `item` shows where it stands. Otherwise nothing changed: `answered` (someone
 * answered or changed it first), `reworded` (the agent changed it since that revision) or `closed`
 * (withdrawn, say). A failure to save throws instead.
 */
export interface DashboardResult {
  status: "done" | "answered" | "reworded" | "closed";
  item: DashboardItem;
}

/** Whether GitHub shows nothing left to do on a linked PR: open, checks passed or none, and nothing asked for. What GitHub hasn't said counts against it. Says nothing about its thread, or about the PR it may be stacked on. */
export function prReady(link: Pick<ThreadLink, "kind" | "state" | "pr">): boolean {
  const { pr } = link;
  return link.kind === "github-pr" && link.state === "open" && !!pr && !pr.running
    && (pr.checks === null || pr.checks === "passing") && pr.conflicts === false && pr.review !== "changes-requested" && pr.unresolved === 0;
}

/**
 * What GitHub shows is left to do on an open PR, in a few words; null when nothing is. Anything it has never said
 * counts against it. While it works out conflicts again, as after each merge, its last answer stands.
 */
export function prBlocker(link: Pick<ThreadLink, "kind" | "state" | "pr">): string | null {
  if (prReady(link)) return null;
  const { pr } = link;
  if (link.state === "draft") return "draft";
  if (!pr) return "checking GitHub";
  if (pr.conflicts) return CONFLICTS_LABEL.toLowerCase();
  if (pr.checks === "failing") return CHECKS_LABEL.failing.toLowerCase();
  if (pr.review === "changes-requested") return REVIEW_LABEL["changes-requested"].toLowerCase();
  if (pr.unresolved) return unresolvedLabel(pr.unresolved);
  if (pr.checks === "pending" || pr.running) return CHECKS_LABEL.pending.toLowerCase();
  return "checking for conflicts";
}

/** Why the review a note records doesn't make the PR ready as GitHub has it now, in a few words. Null when it does, or when the note is from before notes named a commit. */
export function reviewGap({ reviewedHead, noCi }: Pick<ReadyBody, "reviewedHead" | "noCi">, pr: Pick<PrStatus, "head" | "checks"> | null): string | null {
  if (!reviewedHead) return null;
  if (!pr?.head) return "checking GitHub";
  if (pr.head !== reviewedHead) return "changed since its review";
  // None yet is no pass, unless the agent checked that the repository has no CI.
  return pr.checks || noCi ? null : "no checks reported yet";
}

/** What a recorded review still waits for, in a few words. Null when nothing. Leaves out what the PR may be stacked on. */
export const readyGap = (note: ReadyBody, link: Pick<ThreadLink, "kind" | "state" | "pr">): string | null =>
  reviewGap(note, link.pr) ?? prBlocker(link);

/** Whether a note lists its PR as ready, given what GitHub shows. Leaves out what it may be stacked on. */
export const marksReady = (note: ReadyBody, link: Pick<ThreadLink, "kind" | "state" | "pr">): boolean =>
  !note.notReady && !readyGap(note, link);

/** Where a choice made for now stands, given its PR as last seen. Only a merge is Nimis's to tell. */
export function choiceStage({ until, reached }: Pick<DecidedForNow, "until" | "reached">, pr: Pick<ThreadLink, "kind" | "state" | "pr"> | null): ChoiceStage {
  if (until === "never") return "cheap";
  if (until !== "merge") return reached ?? "cheap";
  if (!pr) return "cheap";
  if (pr.state === "merged") return "hard";
  return prReady(pr) ? "soon" : "cheap";
}

/** The item an ask_user result is about, from its text, which is JSON with `itemId`. For showing the card at the call. */
export function resultItemId(text: string): string | null {
  try {
    const id = (JSON.parse(text) as { itemId?: unknown } | null)?.itemId;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}
