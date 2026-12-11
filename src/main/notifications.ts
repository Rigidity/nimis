import { type ApprovalRequest, type AttentionReason, type BackendEvent, needsAttention, type Settings, type Thread } from "@shared/types";
import { toolLabel, toolSummary } from "@shared/tools";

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
  click(): void;
  action(index: number): void;
}

/** A notification on screen (or in Notification Center), which nimis takes away once it's out of date. */
export interface ShownNotification {
  close(): void;
}

/** What the Notifier needs from the desktop app and the backend; Electron's in src/main/index.ts, a fake in tests. */
export interface NotifierHost {
  show(spec: NotificationSpec, handlers: NotificationHandlers): ShownNotification;
  /** Whether nimis is out of the user's sight: no window, or a window without the focus. */
  inBackground(): boolean;
  settings(): Settings;
  thread(threadId: string): Thread | undefined;
  projectName(projectId: string): string | undefined;
  pendingApprovals(): ApprovalRequest[];
  resolveApproval(id: string, allow: boolean): void;
  /** Brings nimis to the front, showing the thread. */
  openThread(threadId: string): void;
}

/** Notifications are short; a long command or error is cut to this many characters. */
const MAX_BODY = 180;

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_BODY ? `${line.slice(0, MAX_BODY - 1)}…` : line;
}

/** What an approval's notification says: who wants to use which tool, on what. */
export function approvalBody(request: ApprovalRequest): string {
  const summary = toolSummary(request.input);
  const who = request.agentId ? "A sub-agent" : "Claude";
  return clip(`${who} wants to use ${toolLabel(request.toolName)}${summary ? `: ${summary}` : ""}`);
}

/**
 * Shows a system notification when a thread starts needing the user while nimis is in the background,
 * if the alertNotify setting is on: an approval's has Allow and Deny, which answer it from the
 * notification; the others have Open. Clicking one opens its thread. A thread has at most one at a time,
 * which goes once the thread no longer needs the user (it's seen, answered, working again, settled,
 * snoozed or deleted), or is opened in nimis. Notifications are silent: the alertSound setting's chime
 * plays (or doesn't) in the window, as before.
 */
export class Notifier {
  /** Each thread's notification, and the approval it asks about, if it's an approval's. */
  private shown = new Map<string, { notification: ShownNotification; approvalId: string | null }>();

  constructor(private host: NotifierHost) {}

  /** Follows the backend's events; call it with every one. */
  handle(event: BackendEvent): void {
    switch (event.type) {
      case "thread-attention":
        this.notify(event.threadId, event.reason);
        break;
      case "approval-resolved": {
        const shown = this.shown.get(event.threadId);
        if (shown?.approvalId !== event.id) break;
        this.clear(event.threadId);
        // Several approvals at once start the thread needing the user only once, so the next one waiting gets its own.
        const next = this.host.pendingApprovals().find((a) => a.threadId === event.threadId);
        if (next) this.notify(event.threadId, "approval", next);
        break;
      }
      case "thread-updated":
        if (!needsAttention(event.thread)) this.clear(event.thread.id);
        break;
      case "thread-deleted":
        this.clear(event.threadId);
        break;
    }
  }

  /** The user opened the thread in nimis, so its notification is no longer news. */
  seen(threadId: string): void {
    this.clear(threadId);
  }

  private notify(threadId: string, reason: AttentionReason, request?: ApprovalRequest): void {
    if (!this.host.settings().alertNotify || !this.host.inBackground()) return;
    const thread = this.host.thread(threadId);
    // Snoozed and settled threads don't call the user over.
    if (!thread || !needsAttention(thread)) return;
    const approval = reason === "approval" ? (request ?? this.host.pendingApprovals().find((a) => a.threadId === threadId)) : undefined;
    if (reason === "approval" && !approval) return;
    const spec: NotificationSpec = {
      threadId,
      title: thread.title,
      subtitle: this.host.projectName(thread.projectId) ?? "",
      body: approval ? approvalBody(approval) : attentionBody(reason, thread),
      actions: approval ? ["Allow", "Deny"] : ["Open"],
    };
    this.clear(threadId);
    const notification = this.host.show(spec, {
      click: () => this.host.openThread(threadId),
      action: (index) => {
        if (!approval) return this.host.openThread(threadId);
        if (index === 0 || index === 1) this.host.resolveApproval(approval.id, index === 0);
      },
    });
    this.shown.set(threadId, { notification, approvalId: approval?.id ?? null });
  }

  private clear(threadId: string): void {
    const shown = this.shown.get(threadId);
    if (!shown) return;
    this.shown.delete(threadId);
    shown.notification.close();
  }
}

function attentionBody(reason: AttentionReason, thread: Thread): string {
  switch (reason) {
    case "failed":
      return clip(thread.error ? `Failed: ${thread.error}` : "Failed.");
    case "snooze-ended":
      return "Back from snooze.";
    default:
      return "Finished.";
  }
}
