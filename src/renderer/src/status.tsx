import type { Thread, ThreadStatus } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** Colors for each kind of thread state: its dot, its text, and a badge's background and text. */
export const TONE = {
  info: { dot: "bg-info animate-pulse ring-3 ring-info/20", text: "text-info", badge: "bg-info/15 text-info" },
  success: { dot: "bg-success", text: "text-success", badge: "bg-success/15 text-success" },
  warning: { dot: "bg-warning ring-3 ring-warning/20", text: "text-warning", badge: "bg-warning/15 text-warning" },
  destructive: { dot: "bg-destructive", text: "text-destructive", badge: "bg-destructive/12 text-destructive" },
};

export const STATUS: Record<ThreadStatus, { label: string; tone: keyof typeof TONE }> = {
  creating: { label: "Creating worktree", tone: "info" },
  "setting-up": { label: "Running setup", tone: "info" },
  idle: { label: "Ready", tone: "success" },
  running: { label: "Working", tone: "info" },
  "awaiting-approval": { label: "Needs approval", tone: "warning" },
  error: { label: "Error", tone: "destructive" },
};

export function StatusDot({ status }: { status: ThreadStatus }) {
  return <span className={cn("size-1.75 shrink-0 rounded-full", TONE[STATUS[status].tone].dot)} />;
}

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
