import { type ReactNode, useEffect, useRef, useState } from "react";
import type { TurnUsage } from "@shared/types";
import { accountLabel, type AccountKey, accountProvider, type ProviderAccount } from "@shared/accounts";
import { isProviderId, PROVIDER_IDS, type ProviderId, providerLabel } from "@shared/providers";
import { CodexHistoryView } from "./CodexHistoryView";
import { PrOutcomesView } from "./PrOutcomesView";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { count } from "./activity";
import { errorText, showError } from "./errors";
import { LoadFailure } from "./LoadFailure";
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
  accountHistory,
} from "./usageHistory";

/** A provider's own history, or what merged PRs took with either. */
export type HistoryTab = ProviderId | "prs";

export const HISTORY_SUBTITLES: Record<HistoryTab, string> = {
  claude: "Where Claude usage went by day, project and thread.",
  codex: "Codex requests and ChatGPT subscription limits.",
  prs: "What each merged PR took, and the models that worked on it.",
};

const dayName = (start: number, today: number, style: "short" | "long" = "long") =>
  start === today
    ? "Today"
    : new Date(start).toLocaleDateString(undefined, style === "short" ? { month: "short", day: "numeric" } : { weekday: "short", month: "short", day: "numeric" });

/**
 * What was loaded, and what to show in its place until then: that it's loading, or why it failed.
 * Keep the previous results during a refresh only if they cover the requested range.
 */
function useHistory<T>(provider: HistoryTab, load: (since: number) => Promise<T>, since: number): [T | null, ReactNode] {
  const [data, setData] = useState<{ since: number; value: T } | null>(null);
  const shown = data && data.since <= since ? data.value : null;
  const showing = useRef(false);
  showing.current = shown !== null;
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError(null);
    let live = true;
    let loading = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A slow paired device should still receive results during continuous activity.
    // Collapse a burst of changes into one follow-up read after the current one settles.
    function later() {
      pending = true;
      if (!loading) timer ??= setTimeout(refresh, 500);
    }
    async function refresh() {
      timer = undefined;
      pending = false;
      loading = true;
      try {
        const value = await load(since);
        if (live) {
          setData({ since, value });
          setError(null);
        }
      } catch (err) {
        if (live && showing.current) showError(err);
        else if (live) setError(errorText(err));
      } finally {
        loading = false;
        if (live && pending) later();
      }
    }
    const off = window.nimis.onEvent((e) => {
      // A finished turn's row is written before its result updates the thread.
      // A paired device that reconnects may have missed some.
      if (e.type === "resync" || (e.type === "thread-updated" && (provider === "prs" || e.thread.provider === provider))) later();
      if (e.type === "thread-deleted" || e.type === "projects-changed") later();
      if (provider === "codex" && (e.type === "codex-tokens-updated" || (e.type === "usage-updated" && accountProvider(e.account) === provider))) later();
    });
    timer = setTimeout(refresh, 0);
    return () => {
      live = false;
      off();
      clearTimeout(timer);
    };
  }, [provider, load, since, attempt]);
  return [shown, error === null ? <p role="status">Loading…</p> : <LoadFailure text={`Couldn't load the history. ${error}`} retry={() => setAttempt((n) => n + 1)} />];
}

interface HistoryProps {
  accounts: ProviderAccount[] | undefined;
  provider: HistoryTab;
  onProviderChange: (provider: HistoryTab) => void;
  onOpenThread: (threadId: string) => void;
}

export function UsageHistoryView({ accounts, provider, onProviderChange, onOpenThread }: HistoryProps) {
  useMinuteTick();
  const [days, setDays] = useState<number>(HISTORY_RANGES[0]);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ToggleGroup type="single" variant="outline" size="sm" value={provider} aria-label="History"
          onValueChange={(v) => (isProviderId(v) || v === "prs") && onProviderChange(v)}>
          {PROVIDER_IDS.map((id) => (
            <ToggleGroupItem key={id} value={id} className="h-7 px-2.5 text-xs">{providerLabel(id)}</ToggleGroupItem>
          ))}
          <ToggleGroupItem value="prs" className="h-7 px-2.5 text-xs">Merged PRs</ToggleGroupItem>
        </ToggleGroup>
        <ToggleGroup type="single" variant="outline" size="sm" value={String(days)} onValueChange={(v) => v && setDays(Number(v))} aria-label="Range">
          {HISTORY_RANGES.map((n) => (
            <ToggleGroupItem key={n} value={String(n)} className="h-7 px-2.5 text-xs">
              {n} days
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {provider === "prs" ? <PrHistory days={days} /> : provider === "codex" ? <CodexHistory accounts={accounts} days={days} onOpenThread={onOpenThread} /> : <ClaudeHistory accounts={accounts} days={days} onOpenThread={onOpenThread} />}
    </>
  );
}

function CodexHistory({ accounts, days, onOpenThread }: Pick<HistoryProps, "accounts" | "onOpenThread"> & { days: number }) {
  const [chosen, setChosen] = useState<string>();
  const [history, waiting] = useHistory("codex", window.nimis.getCodexHistory, dayStart(Date.now(), days - 1));
  return !history ? waiting : <CodexHistoryView accounts={accounts} onOpenThread={onOpenThread} history={history} days={days} chosen={chosen} onChoose={setChosen} />;
}

function PrHistory({ days }: { days: number }) {
  const [prs, waiting] = useHistory("prs", window.nimis.getPrOutcomes, dayStart(Date.now(), days - 1));
  return !prs ? waiting : <PrOutcomesView prs={prs} days={days} />;
}

async function loadClaude(since: number): Promise<TurnUsage[]> {
  return (await window.nimis.getUsageHistory(since)).filter((turn) => turn.provider === "claude");
}

function ClaudeHistory({ accounts, days, onOpenThread }: Pick<HistoryProps, "accounts" | "onOpenThread"> & { days: number }) {
  const [all, waiting] = useHistory("claude", loadClaude, dayStart(Date.now(), Math.max(...HISTORY_RANGES) - 1));
  const [chosen, setChosen] = useState<string | null>(null);
  const [pickedAccount, setAccount] = useState<AccountKey>();
  if (!all) return waiting;
  const { used, account, turns, limits, measures } = accountHistory(all, pickedAccount);
  const measure = measures.find((m) => measureKey(m) === chosen) ?? measures[0];
  const now = Date.now();
  const summary = summarizeUsage(turns, measure, days, now);

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {used.length > 1 && (
          <Select value={account ?? "all"} onValueChange={(v) => setAccount(v === "all" ? undefined : (v as AccountKey))}>
            <SelectTrigger size="sm" aria-label="Account"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All accounts</SelectItem>
              {used.map((key) => <SelectItem key={key} value={key}>{accountLabel(key, accounts)}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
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
        <p className="mt-3 text-xs text-muted-foreground">{measureNote(measure, summary, limits, !account && used.length > 1)}</p>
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
function measureNote(measure: UsageMeasure, summary: UsageSummary, limits: boolean, allAccounts: boolean): string {
  if (measure.kind === "cost") {
    const plan = limits ? ` On a claude.ai plan, turns use your plan's limits instead; pick ${allAccounts ? "an account" : "a limit"} above to see an estimate of that.` : "";
    return `What each turn cost at API list prices, as Claude Code reports it.${plan} Naming threads isn't counted.`;
  }
  const left = summary.unestimated ? ` ${count(summary.unestimated, "turn")} in this range had no estimate (from before Nimis had learned enough, or on an API key) and aren't counted.` : "";
  return `Estimated from each turn's cost and how your plan's usage has risen with cost. Using the plan outside Nimis can make these too high for a while.${left}`;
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
