import { Gauge } from "lucide-react";
import { formatPercent, type PlanUsage, tightestWindow, type UsageWindow, usageWindowLabel } from "@shared/types";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";

/** Bar color for a window: amber from 75%, red from 90% or once the limit is hit. */
function tone(w: UsageWindow): { bar: string; text: string } {
  if (w.status === "rejected" || w.utilization >= 0.9) return { bar: "bg-destructive", text: "text-destructive" };
  if (w.utilization >= 0.75) return { bar: "bg-warning", text: "text-warning" };
  return { bar: "bg-foreground/55", text: "" };
}

function Bar({ window, className }: { window: UsageWindow; className?: string }) {
  return (
    <div className={cn("h-1.5 overflow-hidden rounded-full bg-muted", className)}>
      <div className={cn("h-full rounded-full transition-[width]", tone(window).bar)} style={{ width: `${Math.min(100, window.utilization * 100)}%` }} />
    </div>
  );
}

/** "in 2h 30m", "in 3d 4h". */
function until(ms: number): string {
  const minutes = Math.max(0, Math.round((ms - Date.now()) / 60_000));
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours}h ${minutes % 60}m`;
  return `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function ago(ms: number): string {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/**
 * The plan's usage at a glance, in the top right corner: the limit closest to running out, with
 * every limit and when it resets on hover. Hidden until a session has reported usage, which an
 * API key session never does.
 */
export function UsageMeter({ usage }: { usage: PlanUsage | null }) {
  const tightest = tightestWindow(usage);
  if (!usage || !tightest) return null;
  // A window that has reset since the report no longer says anything about usage now.
  const stale = (w: UsageWindow) => w.resetsAt !== null && w.resetsAt <= Date.now();
  return (
    <HoverCard openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        <button
          className="no-drag flex h-6 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground"
          aria-label={`Plan usage: ${formatPercent(tightest.utilization)} of the ${usageWindowLabel(tightest.id).toLowerCase()} limit`}
        >
          <Gauge className="size-3.5" />
          <span>{usageWindowLabel(tightest.id)}</span>
          <Bar window={tightest} className={cn("w-14", stale(tightest) && "opacity-40")} />
          <span className={cn("w-8 text-right font-medium", tone(tightest).text)}>{formatPercent(tightest.utilization)}</span>
        </button>
      </HoverCardTrigger>
      <HoverCardContent align="end" className="w-72 p-3.5">
        <div className="mb-3 text-sm font-medium">Plan usage</div>
        <div className="flex flex-col gap-3">
          {[...usage.windows]
            .sort((a, b) => b.utilization - a.utilization)
            .map((w) => (
              <div key={w.id} className="flex flex-col gap-1.5">
                <div className="flex items-baseline justify-between text-xs">
                  <span className="font-medium">{usageWindowLabel(w.id)}</span>
                  <span className={cn("tabular-nums", tone(w).text)}>{formatPercent(w.utilization)} used</span>
                </div>
                <Bar window={w} className={cn(stale(w) && "opacity-40")} />
                {w.resetsAt !== null && (
                  <div className="text-[11px] text-muted-foreground">{stale(w) ? "Has reset since this report" : `Resets ${until(w.resetsAt)}`}</div>
                )}
              </div>
            ))}
        </div>
        <div className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">Reported by Claude Code {ago(usage.at)}. It updates as threads run.</div>
      </HoverCardContent>
    </HoverCard>
  );
}
