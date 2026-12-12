import { useEffect, useState } from "react";
import type { TurnUsage } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { count } from "./activity";
import { showError } from "./errors";
import { useMinuteTick } from "./time";
import {
  dayStart,
  formatMeasure,
  HISTORY_RANGES,
  limitName,
  measureKey,
  measureLabel,
  summarizeUsage,
  type UsageMeasure,
  type UsageSummary,
  type UsageTotal,
  usageMeasures,
} from "./usageHistory";

const dayName = (start: number, today: number, style: "short" | "long" = "long") =>
  start === today
    ? "Today"
    : new Date(start).toLocaleDateString(undefined, style === "short" ? { month: "short", day: "numeric" } : { weekday: "short", month: "short", day: "numeric" });

/**
 * The turns of the longest range, refetched as threads change (a turn finishes, a rename) or are
 * deleted. Days roll over without a refetch: the view works them out again each minute.
 */
function useTurnHistory(): TurnUsage[] | null {
  const [turns, setTurns] = useState<TurnUsage[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A burst of results (several threads finishing) refetches once.
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setRefresh((n) => n + 1), 500);
    };
    const off = window.nimis.onEvent((e) => {
      // A finished turn's row is written before its result updates the thread.
      // A paired device that reconnects may have missed some.
      if (e.type === "thread-deleted" || e.type === "thread-updated" || e.type === "resync") later();
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    let live = true;
    window.nimis.getUsageHistory(dayStart(Date.now(), Math.max(...HISTORY_RANGES) - 1)).then(
      (t) => live && setTurns(t),
      (err) => live && showError(err),
    );
    return () => {
      live = false;
    };
  }, [refresh]);
  return turns;
}

/**
 * Where usage went: per day over the past week, month or three months, and by project and thread,
 * by cost or (on a plan) by the estimated share of a limit.
 */
export function UsageHistoryView({ onOpenThread }: { onOpenThread: (threadId: string) => void }) {
  useMinuteTick();
  const turns = useTurnHistory();
  const [days, setDays] = useState<number>(HISTORY_RANGES[0]);
  const [chosen, setChosen] = useState<string | null>(null);
  if (!turns) return null;
  const measures = usageMeasures(turns);
  const measure = measures.find((m) => measureKey(m) === chosen) ?? measures[0];
  const now = Date.now();
  const summary = summarizeUsage(turns, measure, days, now);

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup type="single" variant="outline" size="sm" value={String(days)} onValueChange={(v) => v && setDays(Number(v))} aria-label="Range">
          {HISTORY_RANGES.map((n) => (
            <ToggleGroupItem key={n} value={String(n)} className="h-7 px-2.5 text-xs">
              {n} days
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Select value={measureKey(measure)} onValueChange={setChosen}>
          <SelectTrigger size="sm" className="ml-auto" aria-label="Measure">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {measures.map((m) => (
              <SelectItem key={measureKey(m)} value={measureKey(m)}>
                {measureLabel(m)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Card className="gap-0 px-4.5 py-4">
        <div className="flex items-baseline gap-2">
          <span className="text-2xl font-semibold tabular-nums">{formatMeasure(summary.total.value, measure)}</span>
          <span className="text-muted-foreground">
            {measure.kind === "cost" ? "at API prices" : `of the ${limitName(measure.windowId)}`} over {count(summary.total.turns, "turn")}
          </span>
        </div>
        <DayChart summary={summary} measure={measure} now={now} />
        <p className="mt-3 text-xs text-muted-foreground">{measureNote(measure, summary, measures.length > 1)}</p>
      </Card>
      {summary.total.turns > 0 && (
        <>
          <Breakdown
            title="By project"
            rows={summary.projects.map((p) => ({ key: p.projectId, total: p, name: p.name ?? "Removed project", muted: p.name === null }))}
            measure={measure}
          />
          <Breakdown
            title={`Threads that used the most in ${days} days`}
            rows={summary.threads.map((t) => ({
              key: t.threadId,
              total: t,
              name: t.title,
              detail: t.projectName ?? "Removed project",
              muted: !t.exists,
              badge: t.exists ? undefined : "Deleted",
              onOpen: t.exists ? () => onOpenThread(t.threadId) : undefined,
            }))}
            measure={measure}
          />
        </>
      )}
    </>
  );
}

/** `limits`: there are limits to pick instead of cost, so the turns were on a plan. */
function measureNote(measure: UsageMeasure, summary: UsageSummary, limits: boolean): string {
  if (measure.kind === "cost") {
    const plan = limits ? " On a claude.ai plan, turns use your plan's limits instead; pick a limit above to see an estimate of that." : "";
    return `What each turn cost at API list prices, as Claude Code reports it.${plan} Naming threads isn't counted.`;
  }
  const left = summary.unestimated ? ` ${count(summary.unestimated, "turn")} in this range had no estimate (from before nimis had learned enough, or on an API key) and aren't counted.` : "";
  return `Estimated from each turn's cost and how your plan's usage has risen with cost, as in each turn's summary. Usage from outside nimis isn't counted.${left}`;
}

/** One bar per day, scaled to the busiest, with the day's total on hover. */
function DayChart({ summary, measure, now }: { summary: UsageSummary; measure: UsageMeasure; now: number }) {
  const max = Math.max(0, ...summary.days.map((d) => d.value));
  const today = dayStart(now);
  const few = summary.days.length <= 7;
  const first = summary.days[0];
  return (
    <div className="mt-4">
      <div className="relative flex h-36 items-end gap-0.5 border-b border-border" role="list" aria-label="Usage per day">
        {max > 0 && (
          <span className="pointer-events-none absolute top-0 left-0 -translate-y-full text-[10px] text-muted-foreground tabular-nums">{formatMeasure(max, measure)}</span>
        )}
        <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-border" />
        {summary.days.map((d) => {
          const label = `${dayName(d.start, today)}: ${formatMeasure(d.value, measure)}, ${count(d.turns, "turn")}`;
          return (
            <Tooltip key={d.start}>
              <TooltipTrigger asChild>
                <div role="listitem" aria-label={label} className="group flex h-full min-w-0 flex-1 items-end justify-center">
                  <div
                    className={cn("w-full max-w-8 rounded-t-sm bg-foreground/55 group-hover:bg-foreground/80", d.value === 0 && "bg-transparent")}
                    style={{ height: max > 0 && d.value > 0 ? `max(2px, ${(d.value / max) * 100}%)` : 0 }}
                  />
                </div>
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
      <div className="mt-1 flex text-[10px] text-muted-foreground">
        {few ? (
          summary.days.map((d) => (
            <span key={d.start} className="min-w-0 flex-1 truncate text-center">
              {d.start === today ? "Today" : new Date(d.start).toLocaleDateString(undefined, { weekday: "short" })}
            </span>
          ))
        ) : (
          <>
            <span>{first && dayName(first.start, today, "short")}</span>
            <span className="ml-auto">Today</span>
          </>
        )}
      </div>
    </div>
  );
}

interface BreakdownRow {
  key: string;
  total: UsageTotal;
  name: string;
  detail?: string;
  muted?: boolean;
  badge?: string;
  onOpen?: () => void;
}

/** A ranked list, each row with a bar for its share of the top row's. */
function Breakdown({ title, rows, measure }: { title: string; rows: BreakdownRow[]; measure: UsageMeasure }) {
  const max = Math.max(0, ...rows.map((r) => r.total.value));
  return (
    <Card className="gap-0 py-0">
      <h2 className="px-4.5 pt-3.5 pb-2 text-sm font-medium">{title}</h2>
      {rows.map((r) => {
        const body = (
          <>
            <div className="flex min-w-0 items-baseline gap-2">
              <span className={cn("min-w-0 truncate", r.muted && "text-muted-foreground")}>{r.name}</span>
              {r.badge && (
                <Badge variant="secondary" className="shrink-0">
                  {r.badge}
                </Badge>
              )}
              {r.detail && <span className="shrink-0 truncate text-xs text-muted-foreground">{r.detail}</span>}
              <span className="ml-auto shrink-0 tabular-nums">{formatMeasure(r.total.value, measure)}</span>
              <span className="w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{count(r.total.turns, "turn")}</span>
            </div>
            <div className="mt-1.5 h-1 rounded-full bg-muted">
              <div className="h-full rounded-full bg-foreground/55" style={{ width: max > 0 ? `${(r.total.value / max) * 100}%` : 0 }} />
            </div>
          </>
        );
        const row = "block w-full border-t px-4.5 py-2.5 text-left text-sm";
        return r.onOpen ? (
          <button key={r.key} type="button" className={cn(row, "hover:bg-accent/50")} onClick={r.onOpen} title={`Open “${r.name}”`}>
            {body}
          </button>
        ) : (
          <div key={r.key} className={row}>
            {body}
          </div>
        );
      })}
    </Card>
  );
}
