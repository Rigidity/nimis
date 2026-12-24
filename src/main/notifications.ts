import { hiddenPreview, includesApproval, recapPreview, replacedResult, rulesFor } from "@shared/attention";
import { isOrdinary } from "@shared/privacy";
import { type AlertMembers, type ApprovalRequest, type AttentionReason, type BackendEvent, isBusy, needsAttention, type Settings, type Thread } from "@shared/types";
import { questionsIn } from "@shared/questions";
import { toolLabel, toolSubject } from "@shared/tools";
import type { Handlers } from "./api";

/** A notification to show: what it says and the labels of its buttons. */
export interface NotificationSpec {
  /** The thread it's about, which groups it with the thread's others in Notification Center. */
  threadId: string;
  title: string;
  subtitle: string;
  body: string;
  actions: string[];
}

/** What the system's notification does when the user clicks it or one of its buttons (by index into `actions`). */
export interface NotificationHandlers {
  dismiss(): void;
  click(): void;
  action(index: number): void;
}

/** A notification on screen (or in Notification Center), which nimis takes away once it's out of date. */
export interface ShownNotification {
  close(): void;
}

/** What the Notifier needs from the desktop app and the backend; the app's is in backendService.ts, a fake in tests. */
export interface NotifierHost {
  show(spec: NotificationSpec, handlers: NotificationHandlers): ShownNotification;
  dismissed?(threadId: string, stamp?: string, exact?: boolean): void;
  /** Whether nimis is out of the user's sight: no window, or a window without the focus. */
  inBackground(): boolean;
  settings(): Settings;
  /** The headline of the thread's latest reply, once it's written, or soon anyway. */
  headlineReady(threadId: string): Promise<Thread["headline"]>;
  /** Whether quiet hours hold what the thread's current or last turn comes to. */
  quietTurn(threadId: string): boolean;
  thread(threadId: string): Thread | undefined;
  projectName(projectId: string): string | undefined;
  pendingApprovals(): ApprovalRequest[];
  resolveApproval(id: string, allow: boolean): void;
  /** Brings nimis to the front, showing the thread. */
  openThread(threadId: string): void;
}

/** Notifications are short; a long line is cut to this many characters. */
const MAX_LINE = 180;
/**
 * The longest command (or path, URL…) an approval's notification offers Allow for: short enough to
 * show in full as the first two lines of a banner's text.
 */
const MAX_SUBJECT = 80;
/**
 * The tools an approval's notification can offer Allow for, since their subject is what the call
 * does: with the other input fields that change nothing that matters, or "any" for read-only tools.
 * Anything else (Edit or Write and their new contents, an MCP tool that writes, a question, a plan, a
 * sub-agent's prompt) has to be seen in nimis first.
 */
const WHOLE_TOOLS: Record<string, readonly string[] | "any"> = {
  Bash: ["command", "description", "timeout", "run_in_background"],
  Read: "any",
  Glob: "any",
  Grep: "any",
  WebFetch: "any",
  WebSearch: "any",
};

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line;
}

/** Whether a notification showing `subject` whole shows everything the call would do. */
function isWhole(request: ApprovalRequest, subject: string): boolean {
  const fields = WHOLE_TOOLS[request.toolName];
  // Not a control character, which could show as a line break (or hide what follows).
  if (!fields || subject === "" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(subject) || subject.length > MAX_SUBJECT) return false;
  return fields === "any" || Object.keys(request.input).every((key) => fields.includes(key));
}

/**
 * What an approval's notification says: who wants to use which tool (its subtitle), and on what and
 * why it asks (its text), and whether that's the whole call, so it can be allowed from the
 * notification. A whole call's subject is shown as it is, first, where a banner shows it all; any
 * other is cut short and says to open nimis.
 */
export function describeApproval(request: ApprovalRequest): { subtitle: string; body: string; whole: boolean } {
  if (request.assistantProposal) {
    return { subtitle: "Review assistant settings", body: "Open Nimis on this computer or a paired phone to edit, approve or cancel.", whole: false };
  }
  if (request.roleProposal) {
    return { subtitle: "Review a shared worker role", body: "Open Nimis on this computer or a paired phone to edit, approve or cancel.", whole: false };
  }
  const who = request.agentId ? "A sub-agent" : "Claude";
  // A question is answered in nimis, where its options are, so its notification only says what it asks.
  const questions = questionsIn(request.toolName, request.input);
  if (questions) {
    const more = questions.length - 1;
    const lines = [clip(questions[0]!.question), more ? `And ${more} more. Open Nimis to answer.` : "Open Nimis to answer."];
    return { subtitle: `${who} has ${more ? "questions" : "a question"}`, body: lines.join("\n"), whole: false };
  }
  const subject = toolSubject(request.input).trim();
  const whole = isWhole(request, subject);
  const [first = "", ...more] = subject.split("\n");
  const lines = whole ? [subject] : first ? [clip(more.length ? `${first} …` : first)] : [];
  if (request.reason) lines.push(clip(request.reason));
  if (!whole) lines.push("Open Nimis to see all of it.");
  return { subtitle: clip(`${who} wants to use ${toolLabel(request.toolName)}`), body: lines.join("\n"), whole };
}

/**
 * Shows a system notification when a thread starts needing the user while nimis is in the background,
 * if the alertNotify setting is on: an approval's has Allow and Deny, which answer it from the
 * notification (or Deny and Open, when the notification can't show the whole call); a question's and
 * the others have Open. Clicking one opens its thread. A thread has at most one at a time, which goes once the thread
 * no longer needs the user (it's seen, answered, working again, settled, snoozed or deleted), or is
 * opened in nimis. Notifications are silent: the alertSound setting's chime plays (or doesn't) in the
 * window, as before.
 */
export class Notifier {
  /** Each thread's notification, and the approval it asks about, if it's an approval's. */
  private shown = new Map<string, { notification: ShownNotification; hidden: boolean; approvalId: string | null; members?: AlertMembers }>();
  /** The approval being answered from its notification right now. */
  private answering: string | null = null;

  /** The assistant's finished turns waiting for their headline, by thread. */
  private waiting = new Map<string, symbol>();
  /** Threads in a turn that quiet hours hold, or whose end isn't known yet. */
  private quiet = new Set<string>();

  constructor(private host: NotifierHost) {}

  /** Follows the backend's events; call it with every one. */
  handle(event: BackendEvent): void {
    switch (event.type) {
      case "settings-changed":
        if (!this.host.settings().alertNotify) this.clearAll();
        else if (!this.host.settings().alertPreview) {
          for (const [id, item] of this.shown) if (!item.hidden) this.clear(id);
        }
        break;
      case "paired-clear":
        this.clear(event.threadId);
        break;
      case "paired-attention": {
        const { threadId, machine, status } = event;
        this.clear(threadId);
        if (!this.host.settings().alertNotify || !this.host.inBackground()) break;
        // No transcript or local decision buttons in a paired alert.
        const open = () => this.host.openThread(threadId);
        const hidden = event.hidden || this.host.settings().alertPreview === false;
        const notification = this.host.show({
          threadId, title: hidden ? "Nimis" : machine, subtitle: hidden ? "" : "Paired thread", actions: ["Open"],
          body: hidden ? hiddenPreview : event.recap ? "Open Nimis to catch up." : status === "awaiting-approval" ? "Waiting for your input." : status === "error" ? "Thread failed." : "Ready for review.",
        }, { click: open, action: open, dismiss: () => this.dismiss(threadId, undefined, event.members) });
        this.shown.set(threadId, { notification, hidden, approvalId: null, members: event.members });
        break;
      }
      case "thread-attention":
        if (event.reason === "finished" && !event.recap) void this.finished(event.threadId);
        else this.notify(event.threadId, event.reason, event.recap, event.members);
        break;
      case "approval-resolved":
        for (const [id, item] of this.shown) {
          if (includesApproval(item.members, event.threadId, event.id)) this.clear(id);
        }
        if (this.shown.get(event.threadId)?.approvalId !== event.id) break;
        this.clear(event.threadId);
        // Several approvals at once start the thread needing the user only once, so once the user answers
        // one from its notification, the next one waiting gets a notification of its own. Not when it was
        // cancelled: a thread that's stopped or deleted declines its approvals one after another.
        if (event.id === this.answering) this.notify(event.threadId, "approval");
        break;
      case "thread-updated": {
        const { thread } = event;
        // Nothing to take away, or about to be shown.
        if (!this.shown.size && !this.waiting.size) {
          this.quiet.clear();
          break;
        }
        // A turn quiet hours hold alerts nobody yet, so what the user was last told still stands.
        if (this.host.quietTurn(thread.id) && !thread.assistantDisabled && thread.settledAt === null && thread.snoozedUntil === null) {
          if (isBusy(thread.status)) this.quiet.add(thread.id);
          else if (thread.attentionAt !== null) this.quiet.delete(thread.id);
          else if (!this.quiet.has(thread.id)) this.clear(thread.id);
          break;
        }
        this.quiet.delete(thread.id);
        if (thread.assistantDisabled || !needsAttention(thread)) this.clear(thread.id);
        else for (const [id, item] of this.shown) {
          if (replacedResult(item.members, thread)) this.clear(id);
        }
        break;
      }
      case "thread-deleted":
        this.clear(event.threadId);
        break;
    }
  }

  /** The user opened the thread in nimis, so its notification is no longer news. */
  seen(threadId: string): void {
    this.clear(threadId);
  }

  /** Takes every notification away, as nimis quits: their buttons would do nothing once it's gone. */
  clearAll(): void {
    this.waiting.clear();
    for (const threadId of [...this.shown.keys()]) this.clear(threadId);
  }

  /** A turn finished. The assistant's shows its reply's written headline, so it gives that a moment. */
  private async finished(threadId: string): Promise<void> {
    const settings = this.host.settings();
    const thread = this.host.thread(threadId);
    if (!settings.alertNotify || !settings.alertPreview || !this.host.inBackground() || !thread?.assistant) return this.notify(threadId, "finished");
    const wait = Symbol();
    this.waiting.set(threadId, wait);
    const headline = await this.host.headlineReady(threadId);
    // Seen, answered or replaced by other news of the thread since.
    if (this.waiting.get(threadId) !== wait) return;
    this.waiting.delete(threadId);
    // As it was, since a turn quiet hours hold may have followed.
    this.notify(threadId, "finished", undefined, undefined, { ...thread, headline });
  }

  private answer(approvalId: string, allow: boolean): void {
    this.answering = approvalId;
    try {
      this.host.resolveApproval(approvalId, allow);
    } finally {
      this.answering = null;
    }
  }

  private dismiss(id: string, stamp?: string, members?: AlertMembers) {
    if (!members) return this.host.dismissed?.(id, stamp);
    for (const member of members) this.host.dismissed?.(member.threadId, member.stamp, true);
  }

  private notify(threadId: string, reason: AttentionReason, recap?: string, members?: AlertMembers, thread = this.host.thread(threadId)): void {
    if (!this.host.settings().alertNotify || !this.host.inBackground()) return;
    // Snoozed and settled threads don't call the user over.
    if (!thread || !isOrdinary(thread) || thread.assistantDisabled || !needsAttention(thread)) return;
    const settings = this.host.settings();
    if (!recap && rulesFor(settings, thread)[settings.attentionMode ?? "normal"][reason === "approval" ? "decision" : "routine"] !== "immediate") return;
    const open = { label: "Open", run: () => this.host.openThread(threadId) };
    let subtitle = this.host.projectName(thread.projectId) ?? "";
    let body: string;
    let actions: { label: string; run: () => void }[];
    let approvalId: string | null = null;
    const hidden = settings.alertPreview === false;
    if (hidden || recap) {
      subtitle = "";
      body = hidden ? hiddenPreview : clip(recapPreview(recap!, members));
      actions = [open];
      if (reason === "approval") approvalId = this.host.pendingApprovals().find(a => a.threadId === threadId)?.id ?? null;
    } else if (reason === "approval") {
      const approval = this.host.pendingApprovals().find((a) => a.threadId === threadId);
      if (!approval) return;
      approvalId = approval.id;
      const described = describeApproval(approval);
      ({ subtitle, body } = described);
      const deny = { label: "Deny", run: () => this.answer(approval.id, false) };
      // A question is answered in nimis, where its options are.
      if (approval.assistantProposal || questionsIn(approval.toolName, approval.input)) actions = [open];
      else actions = described.whole ? [{ label: "Allow", run: () => this.answer(approval.id, true) }, deny] : [deny, open];
    } else {
      body = attentionBody(reason, thread);
      actions = [open];
    }
    this.clear(threadId);
    const notification = this.host.show(
      { threadId, title: hidden ? "Nimis" : recap ? "Nimis · Catch-up" : thread.title, subtitle, body, actions: actions.map((a) => a.label) },
      { dismiss: () => this.dismiss(threadId, approvalId ? "approval:" + approvalId : String(thread.attentionAt), members), click: open.run, action: (index) => actions[index]?.run() },
    );
    const tracked = members ?? (approvalId ? undefined : [{ threadId, stamp: String(thread.attentionAt) }]);
    this.shown.set(threadId, { notification, hidden, approvalId, members: tracked });
  }

  private clear(threadId: string): void {
    this.waiting.delete(threadId);
    for (const [id, item] of this.shown) {
      if (id !== threadId && !item.members?.some(m => m.threadId === threadId)) continue;
      this.shown.delete(id);
      item.notification.close();
    }
  }
}

function attentionBody(reason: Exclude<AttentionReason, "approval">, thread: Thread): string {
  switch (reason) {
    case "finished":
      // The reply in a line; clicking the notification opens the thread, with all of it.
      return thread.headline?.text ? clip(thread.headline.text) : "Finished.";
    case "failed":
      return clip(thread.error ? `Failed: ${thread.error}` : "Failed.");
    case "snooze-ended":
      return "Back from snooze.";
    case "pr-conflict": {
      // The thread is called over for a PR it implements (see PrConflicts.callOverForConflict); one it only reviews may conflict too.
      const pr = (thread.links ?? []).find((l) => l.kind === "github-pr" && l.role === "implementing" && l.pr?.conflicts);
      return pr ? `${pr.ref} conflicts with its base branch.` : "Its PR conflicts with its base branch.";
    }
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}

/**
 * Shows the thread a notification opened in the window, once the window can: a window that's just
 * been made (or is reloading) hasn't loaded its threads or started listening yet, so the thread
 * waits until the window first asks for the threads, and is sent just after the answer.
 */
export class ThreadOpener {
  private pending: string | null = null;
  private ready = false;

  constructor(private send: (threadId: string) => void) {}

  /** The window started loading its page, so it's not listening until it asks for the threads. */
  loading(): void {
    this.ready = false;
  }

  /** The window asked for the threads: it's listening, and will know the thread once the answer arrives. */
  threadsRequested(): void {
    this.ready = true;
    const threadId = this.pending;
    this.pending = null;
    // After the answer, which goes back before this.
    if (threadId) setImmediate(() => this.send(threadId));
  }

  open(threadId: string): void {
    if (this.ready) this.send(threadId);
    else this.pending = threadId;
  }
}

/**
 * The desktop app's handlers, with what notifications need: opening a thread in nimis takes its
 * notification away (approvals' included, which markThreadSeen otherwise leaves alone), and the
 * first time a window asks for the threads, a thread a notification opened is shown.
 */
export function withNotifications(handlers: Handlers, notifier: Notifier, opener: ThreadOpener): Handlers {
  const { listThreads, markThreadSeen } = handlers;
  return {
    ...handlers,
    markThreadSeen: (threadId, silentReplySeq) => {
      if (silentReplySeq !== undefined) return markThreadSeen(threadId, silentReplySeq);
      notifier.seen(threadId);
      // A paired notification belongs to this Mac. Only the owning Mac can
      // mark its thread seen, via the separately authorized desktop request.
      if (!threadId.startsWith("paired/")) return markThreadSeen(threadId);
    },
    listThreads: async (...args) => {
      const threads = await listThreads(...args);
      opener.threadsRequested();
      return threads;
    },
  };
}
