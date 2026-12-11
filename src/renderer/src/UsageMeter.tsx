import { useRef, useState } from "react";
import { Gauge, TimerReset } from "lucide-react";
import { formatPercent, type PlanUsage, tightestWindow, usageAt, type UsageWindow, usageWindowLabel, windowHasReset } from "@shared/types";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";
import { timeAgoPhrase, timeUntil, useMinuteTick } from "./time";
import { describePace, type Pace, windowPace } from "./usagePace";

type Level = "normal" | "warning" | "danger";

/** How close a window is to its limit: a warning from 75%, danger from 90% or once the limit is hit. */
function level(w: UsageWindow): Level {
  if (w.status === "rejected" || w.utilization >= 0.9) return "danger";
  return w.utilization >= 0.75 ? "warning" : "normal";
}

/**
 * Colors for each level: the bar, the percentage, and, when over pace, the bar up to where usage
 * would be at an even pace and the part used past it.
 */
const TONES: Record<Level, { bar: string; text: string; onPace: string; overPace: string }> = {
  normal: { bar: "bg-foreground/55", text: "", onPace: "bg-foreground/55", overPace: "bg-warning" },
  warning: { bar: "bg-warning", text: "text-warning", onPace: "bg-warning", overPace: "bg-destructive" },
  danger: { bar: "bg-destructive", text: "text-destructive", onPace: "bg-destructive/45", overPace: "bg-destructive" },
};
const tone = (w: UsageWindow) => TONES[level(w)];

const percent = (share: number) => `${Math.min(100, Math.max(0, share * 100))}%`;

/**
 * How much of the limit is used, with the window's pace in the bar: a tick where usage would be at
 * an even pace, the headroom up to it tinted green, and the part used ahead of it amber (red once the
 * window is near its limit).
 */
function Bar({ window, pace, className }: { window: UsageWindow; pace: Pace | null; className?: string }) {
  const used = Math.min(1, window.utilization);
  const colors = tone(window);
  const elapsed = pace?.elapsed ?? 0;
  const ahead = pace?.state === "deficit";
  return (
    <div className={cn("relative h-1.5 rounded-full bg-muted", className)}>
      <div className="absolute inset-0 overflow-hidden rounded-full">
        {pace?.state === "reserve" && !pace.limitReached && <div className="absolute inset-y-0 bg-success/35" style={{ left: percent(used), width: percent(elapsed - used) }} />}
        <div className={cn("absolute inset-y-0 left-0", ahead ? colors.onPace : colors.bar)} style={{ width: percent(ahead ? elapsed : used) }} />
        {ahead && (
          <div className={cn("absolute inset-y-0", colors.overPace)} style={{ left: percent(elapsed), width: percent(used - elapsed) }} />
        )}
      </div>
      {pace && <div className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground" style={{ left: percent(elapsed) }} />}
    </div>
  );
}

const PACE_TEXT: Record<Pace["state"], string> = { reserve: "text-success", deficit: "text-warning", even: "text-muted-foreground", early: "text-muted-foreground" };

/**
 * The plan's usage at a glance, in the top right corner: the limit closest to running out, its
 * pace, and how long until it resets, with every limit on hover. Hidden until a session has reported
 * usage, which an API key session never does.
 */
export function UsageMeter({ usage }: { usage: PlanUsage | null }) {
  useMinuteTick();
  // Opened by hovering, focusing or clicking, so it can be reached even when hover doesn't arrive.
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!usage) return null;
  const now = Date.now();
  const current = usageAt(usage, now);
  const tightest = tightestWindow(current);
  if (!tightest) return null;
  const pace = windowPace(tightest, now);
  const resets = tightest.resetsAt !== null && !windowHasReset(tightest, now) ? timeUntil(tightest.resetsAt) : null;
  const label = [
    `Plan usage: ${formatPercent(tightest.utilization)} of the ${usageWindowLabel(tightest.id).toLowerCase()} limit.`,
    pace && describePace(pace),
    resets && `Resets in ${resets}.`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <HoverCard openDelay={150} closeDelay={100} open={open} onOpenChange={setOpen}>
      <HoverCardTrigger asChild>
        <button
          ref={trigger}
          className="no-drag flex h-6 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground"
          aria-label={label}
          onClick={() => setOpen(true)}
        >
          <Gauge className="size-3.5" />
          <span>{usageWindowLabel(tightest.id)}</span>
          <Bar window={tightest} pace={pace} className="w-14" />
          <span className={cn("w-8 text-right font-medium", tone(tightest).text)}>{formatPercent(tightest.utilization)}</span>
          {resets && (
            <span className="flex items-center gap-1" title="Until the limit resets">
              <TimerReset className="size-3" />
              {resets}
            </span>
          )}
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        align="end"
        className="w-76 p-3.5"
        // A click on the meter isn't a click outside the card, which would close it only to open it again.
        onPointerDownOutside={(e) => {
          if (trigger.current?.contains(e.target as Node)) e.preventDefault();
        }}
      >
        <div className="mb-3 text-sm font-medium">Plan usage</div>
        <div className="flex flex-col gap-3">
          {[...current.windows]
            .sort((a, b) => b.utilization - a.utilization)
            .map((w) => {
              const p = windowPace(w, now);
              return (
                <div key={w.id} className="flex flex-col gap-1.5">
                  <div className="flex items-baseline justify-between text-xs">
                    <span className="font-medium">{usageWindowLabel(w.id)}</span>
                    <span className={cn("tabular-nums", tone(w).text)}>{formatPercent(w.utilization)} used</span>
                  </div>
                  <Bar window={w} pace={p} />
                  {p && <div className={cn("text-[11px]", p.limitReached ? "text-destructive" : PACE_TEXT[p.state])}>{describePace(p)}</div>}
                  {w.resetsAt !== null && (
                    <div className="text-[11px] text-muted-foreground">{windowHasReset(w, now) ? "Reset since the last report" : `Resets in ${timeUntil(w.resetsAt)}`}</div>
                  )}
                </div>
              );
            })}
        </div>
        <div className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
          The tick in each bar is where usage would be at an even pace. Reported by Claude Code {timeAgoPhrase(usage.at)}. It updates as threads run.
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
