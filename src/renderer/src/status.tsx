import type { ResumeWait, Thread, ThreadStatus } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** Colors for each kind of thread state: its text, and a badge's background and text. */
export const TONE = {
  info: { text: "text-info", badge: "bg-info/15 text-info" },
  success: { text: "text-success", badge: "bg-success/15 text-success" },
  warning: { text: "text-warning", badge: "bg-warning/15 text-warning" },
  destructive: { text: "text-destructive", badge: "bg-destructive/12 text-destructive" },
};

export const STATUS: Record<ThreadStatus, { label: string; tone: keyof typeof TONE }> = {
  creating: { label: "Creating worktree", tone: "info" },
  "setting-up": { label: "Running setup", tone: "info" },
  idle: { label: "Ready", tone: "success" },
  running: { label: "Working", tone: "info" },
  "awaiting-approval": { label: "Needs approval", tone: "warning" },
  error: { label: "Error", tone: "destructive" },
};

/** What a thread says while it waits to be picked up again after a restart. */
export const RESUME_WAIT: Record<ResumeWait, string> = {
  turn: "Waiting to resume: threads go one at a time",
  busy: "Waiting to resume: this computer is busy",
  crash: "Waiting to resume: Nimis stopped unexpectedly",
};

/** A few words for what the thread is doing. */
export const statusLabel = (thread: Pick<Thread, "status" | "resumeWait">) => (thread.resumeWait ? RESUME_WAIT[thread.resumeWait] : STATUS[thread.status].label);

/** Short words for why a thread is waiting on the user, short enough for a sidebar row. */
const ATTENTION_LABEL: Partial<Record<ThreadStatus, string>> = { "awaiting-approval": "Approval", error: "Failed" };

/** Why a thread is waiting on the user, in its status's tone. */
export function AttentionBadge({ thread, className }: { thread: Thread; className?: string }) {
  return (
    <Badge className={cn("rounded px-1.5 py-px text-[10px]", TONE[STATUS[thread.status].tone].badge, className)}>
      {ATTENTION_LABEL[thread.status] ?? STATUS[thread.status].label}
    </Badge>
  );
}
