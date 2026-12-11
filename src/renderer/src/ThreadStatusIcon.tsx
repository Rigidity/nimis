import type { TaskCounts, ThreadStatus } from "@shared/types";
import { cn } from "@/lib/utils";
import { activeTasks, count } from "./activity";
import { STATUS } from "./status";

/**
 * What a thread's status icon shows. The glyph fills up as the thread becomes the user's to act on:
 * an open spinning arc while it works, a half-filled ring while its turn is over but sub-agents or
 * background commands it started still run, and a solid dot once it's done. Only states that want the user get a color.
 */
export type Indicator = "working" | "pending" | "ready" | "seen" | "approval" | "error";

/**
 * The thread's indicator. `waiting` is whether it waits on the user (it finished and they haven't
 * looked; see `waitingOnUser`), and `tasks` what its session is still running.
 */
export function threadIndicator(status: ThreadStatus, waiting: boolean, tasks?: TaskCounts): Indicator {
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
      if (activeTasks(tasks) > 0) return "pending";
      return waiting ? "ready" : "seen";
  }
}

/** A few words for the thread's state, for tooltips and the thread header. */
export function indicatorLabel(status: ThreadStatus, indicator: Indicator, tasks?: TaskCounts): string {
  if (indicator === "pending") return `Waiting on ${tasksText(tasks)}`;
  if (indicator === "ready") return "Ready for you";
  return STATUS[status].label;
}

/** What a thread's session is running, in words: "1 sub-agent", "2 sub-agents and 1 background task". */
export function tasksText(tasks: TaskCounts | undefined): string {
  const parts = [];
  if (tasks?.subagents) parts.push(count(tasks.subagents, "sub-agent"));
  if (tasks?.otherTasks) parts.push(count(tasks.otherTasks, "background task"));
  return parts.join(" and ");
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
      // The whole glyph turns (the faint ring looks the same at any angle), and it turns on a wrapping
      // span: Chromium can't run an animation on an <svg> or anything inside one on the compositor,
      // so spinning the arc itself restyled, laid out and repainted the window on every frame for as
      // long as any thread worked, a steady 15-20% of a core. The span takes the svg's size, which the
      // thread header overrides with its own [&_svg] size, so the glyph turns about its center.
      return (
        <span
          className={cn("inline-flex shrink-0 animate-[spin_1.2s_linear_infinite] motion-reduce:animate-none", INDICATOR_TEXT[indicator], className)}
          aria-hidden
        >
          <svg viewBox="0 0 12 12" fill="none" className="size-3 shrink-0">
            <circle cx="6" cy="6" r="4.25" stroke="currentColor" strokeWidth="1.5" opacity="0.25" />
            <path d="M6 1.75 A4.25 4.25 0 1 1 1.75 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </span>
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
