import type { ThreadStatus } from "@shared/types";
import { cn } from "@/lib/utils";

/**
 * What a thread's status icon shows. The glyph fills up as the thread becomes the user's to act on:
 * an open spinning arc while it works, a half-filled ring while its turn is over but sub-agents it
 * started still run, and a solid dot once it's done. Only states that want the user get a color.
 */
export type Indicator = "working" | "pending" | "ready" | "seen" | "approval" | "error";

/**
 * The thread's indicator. `waiting` is whether it waits on the user (it finished and they haven't
 * looked; see `waitingOnUser`), and `subagents` how many sub-agents its session is still running.
 */
export function threadIndicator(status: ThreadStatus, waiting: boolean, subagents: number): Indicator {
  switch (status) {
    case "creating":
    case "setting-up":
    case "running":
      return "working";
    case "awaiting-approval":
      return "approval";
    case "error":
      return "error";
    case "idle":
      if (subagents > 0) return "pending";
      return waiting ? "ready" : "seen";
  }
}

const SETUP_LABEL = { creating: "Creating worktree", "setting-up": "Running setup" } as const;

/** A few words for the thread's state, for tooltips and the thread header. */
export function indicatorLabel(status: ThreadStatus, indicator: Indicator, subagents: number): string {
  switch (indicator) {
    case "working":
      return status === "creating" || status === "setting-up" ? SETUP_LABEL[status] : "Working";
    case "pending":
      return subagents === 1 ? "Waiting on 1 sub-agent" : `Waiting on ${subagents} sub-agents`;
    case "ready":
      return "Ready for you";
    case "seen":
      return "Ready";
    case "approval":
      return "Needs approval";
    case "error":
      return "Error";
  }
}

/** Each state's color, for the icon and the label next to it: neutral unless the state wants the user. */
export const INDICATOR_TEXT: Record<Indicator, string> = {
  working: "text-muted-foreground",
  pending: "text-muted-foreground",
  ready: "text-success",
  seen: "text-muted-foreground",
  approval: "text-warning",
  error: "text-destructive",
};

/** The thread's status as a 12px glyph; see `Indicator`. */
export function ThreadStatusIcon({ indicator, className }: { indicator: Indicator; className?: string }) {
  const base = cn("size-3 shrink-0", INDICATOR_TEXT[indicator], className);
  switch (indicator) {
    case "working":
      return (
        <svg viewBox="0 0 12 12" fill="none" className={base} aria-hidden>
          <circle cx="6" cy="6" r="4.25" stroke="currentColor" strokeWidth="1.5" opacity="0.25" />
          <path
            d="M6 1.75 A4.25 4.25 0 1 1 1.75 6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            className="origin-center animate-[spin_1.2s_linear_infinite] motion-reduce:animate-none"
          />
        </svg>
      );
    case "pending":
      return (
        <svg viewBox="0 0 12 12" fill="none" className={base} aria-hidden>
          <circle cx="6" cy="6" r="4.25" stroke="currentColor" strokeWidth="1.5" />
          <path d="M6 3 A3 3 0 0 0 6 9 Z" fill="currentColor" />
        </svg>
      );
    case "seen":
      return (
        <svg viewBox="0 0 12 12" fill="none" className={cn(base, "text-muted-foreground/45")} aria-hidden>
          <circle cx="6" cy="6" r="3.25" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 12 12" className={base} aria-hidden>
          <circle cx="6" cy="6" r="4.25" fill="currentColor" />
        </svg>
      );
  }
}
