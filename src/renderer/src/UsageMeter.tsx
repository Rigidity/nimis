import { useState } from "react";
import { ChartColumn, Gauge, OctagonPause, TimerReset } from "lucide-react";
import { PROVIDER_IDS, type ProviderId, providerLabel } from "@shared/providers";
import {
  describeUsageStop,
  formatPercent,
  type GitHubRateLimit,
  type PlanUsage,
  type ProviderUsage,
  tightestWindow,
  usageAt,
  type UsageStop,
  usageStopFor,
  type UsageWindow,
  usageWindowLabel,
  windowHasReset,
} from "@shared/types";
import { cn } from "@/lib/utils";
import { timeAgoPhrase, timeUntil, useMinuteTick } from "./time";
import { GitHubLogo, ProviderLogo } from "./ProviderLogo";
import { TopBarHoverCard } from "./TopBarHoverCard";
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

const PACE_TEXT: Record<Pace["state"], string> = { reserve: "text-success", deficit: "text-warning", even: "text-muted-foreground" };

/**
 * Each provider's plan usage at a glance, in the top right corner (see ProviderMeter). A provider
 * none of whose sessions has reported usage (as an API key session never does) has none.
 */
export function UsageMeter({ usage, stopPercent, onOpenHistory }: { usage: ProviderUsage; stopPercent: number | null; onOpenHistory: () => void }) {
  const reporting = PROVIDER_IDS.filter((p) => usage[p]);
  return reporting.map((provider) => (
    <ProviderMeter key={provider} provider={provider} usage={usage[provider]!} named={reporting.length > 1} stopPercent={stopPercent} onOpenHistory={onOpenHistory} />
  ));
}

/**
 * A provider's plan usage: the limit closest to running out, its pace, and how long until it resets,
 * with every limit on hover. `named` shows which provider's it is, when there's more than one.
 */
function ProviderMeter({
  provider,
  usage,
  named,
  stopPercent,
  onOpenHistory,
}: {
  provider: ProviderId;
  usage: PlanUsage;
  named: boolean;
  stopPercent: number | null;
  onOpenHistory: () => void;
}) {
  useMinuteTick();
  const [open, setOpen] = useState(false);
  const now = Date.now();
  const stop = usageStopFor(provider, usage, stopPercent, now);
  const current = usageAt(usage, now);
  const tightest = tightestWindow(current);
  if (!tightest) return null;
  const pace = windowPace(tightest, now);
  const resets = tightest.resetsAt !== null && !windowHasReset(tightest, now) ? timeUntil(tightest.resetsAt) : null;
  const label = [
    `${providerLabel(provider)} plan usage: ${formatPercent(tightest.utilization)} of the ${usageWindowLabel(tightest.id).toLowerCase()} limit.`,
    pace && describePace(pace),
    resets && `Resets in ${resets}.`,
    stop && `nimis has stopped ${providerLabel(provider)}'s threads.`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <TopBarHoverCard
      label={label}
      open={open}
      onOpenChange={setOpen}
      contentClassName="w-76 p-3.5"
      trigger={
        <>
          {/*
            With more than one provider, the provider's logo says whose meter it is. On a phone, left out
            for room: the limit's name always, and with more than one provider, all but the logo and the
            percentage (colored by how close the limit is), so the meters fit beside each other. The card
            has the rest.
          */}
          {named ? <ProviderLogo provider={provider} /> : !stop && <Gauge className="size-3.5" />}
          {stop && <OctagonPause className="size-3.5 text-destructive" />}
          <span className="max-md:hidden">{usageWindowLabel(tightest.id)}</span>
          <Bar window={tightest} pace={pace} className={cn("w-14", named && "max-md:hidden")} />
          <span className={cn("w-8 text-right font-medium", named && "max-md:w-auto", tone(tightest).text)}>{formatPercent(tightest.utilization)}</span>
          {resets && (
            <span className={cn("flex items-center gap-1", named && "max-md:hidden")} title="Until the limit resets">
              <TimerReset className="size-3" />
              {resets}
            </span>
          )}
        </>
      }
    >
      <div className="mb-3 text-sm font-medium">{providerLabel(provider)} plan usage</div>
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
                {p && <div className={cn("text-[11px]", p.limitReached ? "text-destructive" : p.early ? "text-muted-foreground" : PACE_TEXT[p.state])}>{describePace(p)}</div>}
                {w.resetsAt !== null && (
                  <div className="text-[11px] text-muted-foreground">{windowHasReset(w, now) ? "Reset since the last report" : `Resets in ${timeUntil(w.resetsAt)}`}</div>
                )}
              </div>
            );
          })}
      </div>
      {stopPercent !== null && (
        <div className={cn("mt-3 flex items-start gap-1.5 border-t pt-2.5 text-[11px]", stop ? "text-destructive" : "text-muted-foreground")}>
          <OctagonPause className="mt-px size-3 shrink-0" />
          <span>{stop ? stopText(stop) : `nimis stops ${providerLabel(provider)}'s threads if a weekly limit reaches ${stopPercent}% (see Settings).`}</span>
        </div>
      )}
      <div className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
        The tick in each bar is where usage would be at an even pace. Reported by {providerLabel(provider)} {timeAgoPhrase(usage.at)}. It updates as threads run.
      </div>
      <button
        type="button"
        className="mt-2.5 flex w-full items-center gap-1.5 border-t pt-2.5 text-xs font-medium hover:underline"
        onClick={() => {
          setOpen(false);
          onOpenHistory();
        }}
      >
        <ChartColumn className="size-3.5" />
        Usage history
      </button>
    </TopBarHoverCard>
  );
}

/** Below this many points left, nimis checks linked PRs less often (LOW_QUOTA in src/main/github.ts). */
const GITHUB_LOW_QUOTA = 1000;

/**
 * How much of the gh user's hourly GitHub GraphQL rate limit is used, as GitHub said when nimis last
 * checked linked issues and PRs, and how long until it resets; nothing until nimis has asked GitHub
 * anything. Once the reset time passes, it shows the limit as unused until the next check says otherwise.
 */
export function GitHubRateMeter({ rateLimit }: { rateLimit: GitHubRateLimit | null }) {
  useMinuteTick();
  const [open, setOpen] = useState(false);
  if (!rateLimit) return null;
  const now = Date.now();
  const reset = now >= rateLimit.resetAt;
  const remaining = reset ? rateLimit.limit : Math.max(0, rateLimit.remaining);
  const window: UsageWindow = {
    id: "github",
    utilization: 1 - remaining / rateLimit.limit,
    resetsAt: rateLimit.resetAt,
    status: remaining === 0 ? "rejected" : "allowed",
  };
  const resets = reset ? null : timeUntil(rateLimit.resetAt);
  const left = `${remaining.toLocaleString()} of ${rateLimit.limit.toLocaleString()} points left`;
  const label = [`GitHub API rate limit: ${formatPercent(window.utilization)} used, ${left}.`, resets && `Resets in ${resets}.`].filter(Boolean).join(" ");
  return (
    <TopBarHoverCard
      label={label}
      open={open}
      onOpenChange={setOpen}
      contentClassName="w-76 p-3.5"
      trigger={
        <>
          <GitHubLogo />
          {/* On a phone, only the logo and the percentage, so it fits beside the plan meters. */}
          <Bar window={window} pace={null} className="w-14 max-md:hidden" />
          <span className={cn("w-8 text-right font-medium max-md:w-auto", tone(window).text)}>{formatPercent(window.utilization)}</span>
          {resets && (
            <span className="flex items-center gap-1 max-md:hidden" title="Until the limit resets">
              <TimerReset className="size-3" />
              {resets}
            </span>
          )}
        </>
      }
    >
      <div className="mb-3 text-sm font-medium">GitHub API rate limit</div>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between text-xs">
          <span className="font-medium">GraphQL, hourly</span>
          <span className={cn("tabular-nums", tone(window).text)}>{formatPercent(window.utilization)} used</span>
        </div>
        <Bar window={window} pace={null} />
        <div className="text-[11px] text-muted-foreground tabular-nums">{left}</div>
        <div className="text-[11px] text-muted-foreground">{reset ? "Reset since the last check" : `Resets in ${resets}`}</div>
      </div>
      {!reset && remaining < GITHUB_LOW_QUOTA && (
        <div className="mt-3 flex items-start gap-1.5 border-t pt-2.5 text-[11px] text-warning">
          <OctagonPause className="mt-px size-3 shrink-0" />
          <span>Under {GITHUB_LOW_QUOTA.toLocaleString()} points left: nimis checks linked PRs less often until the limit resets.</span>
        </div>
      )}
      <div className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
        Shared with your own gh and your agents' gh calls. Reported by GitHub {timeAgoPhrase(rateLimit.at)}, when nimis last checked linked issues and PRs.
      </div>
    </TopBarHoverCard>
  );
}

/** describeUsageStop, with how long until the limit resets. */
const stopText = (stop: UsageStop) => describeUsageStop(stop, stop.liftsAt !== null ? timeUntil(stop.liftsAt) : undefined);

/**
 * Above a composer while its provider's work is stopped (see usageStopFor): why, and until when.
 * Nothing otherwise. Keeps its own minute tick, so it goes once the limit resets.
 */
export function UsageStopBanner({ provider, usage, stopPercent }: { provider: ProviderId; usage: ProviderUsage; stopPercent: number | null }) {
  useMinuteTick();
  const now = Date.now();
  const stop = usageStopFor(provider, usage[provider], stopPercent, now);
  if (!stop) return null;
  return (
    <div role="status" className="mb-2 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs">
      <OctagonPause className="mt-px size-3.5 shrink-0 text-destructive" />
      <span className="min-w-0 flex-1">{stopText(stop)}</span>
    </div>
  );
}
