import { Gauge } from "lucide-react";
import { formatPercent, type PlanUsage, tightestWindow, usageAt, type UsageWindow, usageWindowLabel } from "@shared/types";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { timeAgo, timeUntil, useMinuteTick } from "./time";

/** Colors for a window: amber from 75%, red from 90% or once the limit is hit. */
function tone(w: UsageWindow): { bar: string; text: string } {
  if (w.status === "rejected" || w.utilization >= 0.9) return { bar: "bg-destructive", text: "text-destructive" };
  if (w.utilization >= 0.75) return { bar: "bg-warning", text: "text-warning" };
  return { bar: "bg-foreground/55", text: "" };
}

function Bar({ window, className }: { window: UsageWindow; className?: string }) {
  return <Progress value={Math.min(100, window.utilization * 100)} className={cn("h-1.5 bg-muted", className)} indicatorClassName={tone(window).bar} />;
}

/**
 * The plan's usage at a glance, in the top right corner: the limit closest to running out, with
 * every limit and when it resets on hover. Hidden until a session has reported usage, which an
 * API key session never does.
 */
export function UsageMeter({ usage }: { usage: PlanUsage | null }) {
  useMinuteTick();
  if (!usage) return null;
  const now = Date.now();
  const current = usageAt(usage, now);
  const tightest = tightestWindow(current);
  if (!tightest) return null;
  const hasReset = (w: UsageWindow) => w.resetsAt !== null && w.resetsAt <= now;
  const ago = timeAgo(usage.at);
  return (
    <HoverCard openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        <button
          className="no-drag flex h-6 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground"
          aria-label={`Plan usage: ${formatPercent(tightest.utilization)} of the ${usageWindowLabel(tightest.id).toLowerCase()} limit`}
        >
          <Gauge className="size-3.5" />
          <span>{usageWindowLabel(tightest.id)}</span>
          <Bar window={tightest} className="w-14" />
          <span className={cn("w-8 text-right font-medium", tone(tightest).text)}>{formatPercent(tightest.utilization)}</span>
        </button>
      </HoverCardTrigger>
      <HoverCardContent align="end" className="w-72 p-3.5">
        <div className="mb-3 text-sm font-medium">Plan usage</div>
        <div className="flex flex-col gap-3">
          {[...current.windows]
            .sort((a, b) => b.utilization - a.utilization)
            .map((w) => (
              <div key={w.id} className="flex flex-col gap-1.5">
                <div className="flex items-baseline justify-between text-xs">
                  <span className="font-medium">{usageWindowLabel(w.id)}</span>
                  <span className={cn("tabular-nums", tone(w).text)}>{formatPercent(w.utilization)} used</span>
                </div>
                <Bar window={w} />
                {w.resetsAt !== null && (
                  <div className="text-[11px] text-muted-foreground">{hasReset(w) ? "Reset since the last report" : `Resets in ${timeUntil(w.resetsAt)}`}</div>
                )}
              </div>
            ))}
        </div>
        <div className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
          Reported by Claude Code {ago === "now" ? "just now" : `${ago} ago`}. It updates as threads run.
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
