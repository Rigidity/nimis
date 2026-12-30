import { type ReactNode, useState } from "react";
import { ChartColumn, Gauge, OctagonPause, TimerReset } from "lucide-react";
import { type AccountKey, accountsOf, PICKED_REMOVED, type ProviderAccount, unusable, usable } from "@shared/accounts";
import { PROVIDER_IDS, type ProviderId, providerLabel } from "@shared/providers";
import {
  formatPercent,
  type PlanUsage,
  type ProviderUsage,
  tightestWindow,
  usageAt,
  USAGE_REFRESH_NOTES,
  type UsageStop,
  usageStopFor,
  type UsageWindow,
  usageWindowLabel,
  windowHasReset,
} from "@shared/types";
import { cn } from "@/lib/utils";
import { accountHalted, accountStopped, automaticHalted, averageUsage, stopText } from "./accountUsage";
import { timeAgoPhrase, timeUntil, useMinuteTick } from "./time";
import { ProviderLogo } from "./ProviderLogo";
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
 * Each provider's plan usage at a glance, in the top right corner (see ProviderMeter), or with several
 * accounts, their average (see AccountsMeter). A provider none of whose sessions has reported usage (as
 * an API key session never does) has none.
 */
export function UsageMeter({ usage, accounts, stopPercent, onOpenHistory }: { usage: ProviderUsage; accounts?: ProviderAccount[]; stopPercent: number | null; onOpenHistory: (provider: ProviderId) => void }) {
  const reporting = PROVIDER_IDS.map((provider) => ({ provider, own: accountsOf(provider, accounts) })).filter(({ own }) => own.some((a) => usage[a.key]?.windows.length));
  return reporting.map(({ provider, own }) => {
    const shared = { provider, named: reporting.length > 1, stopPercent, onOpenHistory: () => onOpenHistory(provider) };
    return own.length > 1
      ? <AccountsMeter key={provider} accounts={own} usage={usage} {...shared} />
      : <ProviderMeter key={provider} usage={usage[own[0].key]!} {...shared} />;
  });
}

interface MeterProps {
  provider: ProviderId;
  /** Shows which provider's it is, when there's more than one. */
  named: boolean;
  stopPercent: number | null;
  onOpenHistory: () => void;
}

/**
 * What a meter shows in the bar at the top. With more than one provider, the provider's logo says whose
 * meter it is. On a phone, left out for room: the limit's name always, and with more than one provider,
 * all but the logo and the percentage (colored by how close the limit is), so the meters fit beside each
 * other. The card has the rest. On small phones even a single provider's bar moves into the card to keep
 * the percentage and reset time beside the computer readings.
 */
function MeterTrigger({ provider, named, stopped, window, fullest = window, pace, children }: Pick<MeterProps, "provider" | "named"> & { stopped: boolean; window: UsageWindow; fullest?: UsageWindow; pace: Pace | null; children?: ReactNode }) {
  return (
    <>
      {named ? <ProviderLogo provider={provider} /> : !stopped && <Gauge className="size-3.5" />}
      {stopped && <OctagonPause className="size-3.5 text-destructive" />}
      <span className="max-md:hidden">{usageWindowLabel(window.id)}</span>
      <Bar window={window} pace={pace} className={cn("w-14", named ? "max-md:hidden" : "max-[480px]:hidden")} />
      <span className={cn("text-right font-medium md:w-8", tone(fullest).text)}>{formatPercent(window.utilization)}</span>
      {children}
    </>
  );
}

function ResetsIn({ window, named }: { window: UsageWindow; named?: boolean }) {
  if (window.resetsAt === null) return null;
  return (
    <span className={cn("flex items-center gap-1", named && "max-md:hidden")} title="Until the limit resets">
      <TimerReset className="size-3" />
      {timeUntil(window.resetsAt)}
    </span>
  );
}

/** Every limit of one account, the closest to running out first. Beside other accounts (`several`), one that has reset since says so, as the average leaves it out. */
function Windows({ usage, now, several }: { usage: PlanUsage; now: number; several?: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      {[...usageAt(usage, now).windows]
        .sort((a, b) => b.utilization - a.utilization)
        .map((w) => {
          const p = windowPace(w, now);
          if (several && windowHasReset(w, now)) return (
            <div key={w.id} className="flex items-baseline justify-between text-xs">
              <span className="font-medium">{usageWindowLabel(w.id)}</span>
              <span className="text-muted-foreground">Not known since it reset</span>
            </div>
          );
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
  );
}

function StopLine({ stop, stopPercent, provider, each }: { stop: UsageStop | null; stopPercent: number; provider: ProviderId; each?: boolean }) {
  return (
    <div className={cn("mt-3 flex items-start gap-1.5 border-t pt-2.5 text-[11px]", stop ? "text-destructive" : "text-muted-foreground")}>
      <OctagonPause className="mt-px size-3 shrink-0" />
      <span>{stop ? stopText(stop) : `Nimis stops ${each ? "an account" : providerLabel(provider)}'s threads if ${provider === "codex" ? `${each ? "its" : "the"} main weekly limit` : "a weekly limit"} reaches ${stopPercent}% (see Settings).`}</span>
    </div>
  );
}

function HistoryButton({ onClick }: { onClick: () => void }) {
  return (
    // Stays in sight below a card that has to scroll, over its padding.
    <button type="button" className="sticky -bottom-3.5 mt-2.5 -mb-3.5 flex w-full items-center gap-1.5 border-t bg-popover pt-2.5 pb-3.5 text-xs font-medium hover:underline" onClick={onClick}>
      <ChartColumn className="size-3.5" />
      Usage history
    </button>
  );
}

/**
 * The plan usage of a provider with one account: the limit closest to running out, its pace, and how long
 * until it resets, with every limit on hover.
 */
function ProviderMeter({ provider, usage, named, stopPercent, onOpenHistory }: MeterProps & { usage: PlanUsage }) {
  useMinuteTick();
  const [open, setOpen] = useState(false);
  const now = Date.now();
  const stop = usageStopFor(provider, usage, stopPercent, now);
  const current = usageAt(usage, now);
  const tightest = provider === "codex" && stop ? stop.window : tightestWindow(current);
  if (!tightest) return null;
  const pace = windowPace(tightest, now);
  const resets = tightest.resetsAt !== null && !windowHasReset(tightest, now) ? timeUntil(tightest.resetsAt) : null;
  const label = [
    `${providerLabel(provider)} plan usage: ${formatPercent(tightest.utilization)} of the ${usageWindowLabel(tightest.id).toLowerCase()} limit.`,
    pace && describePace(pace),
    resets && `Resets in ${resets}.`,
    stop && `Nimis has stopped ${providerLabel(provider)}'s threads.`,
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
        <MeterTrigger provider={provider} named={named} stopped={!!stop} window={tightest} pace={pace}>
          {resets && <ResetsIn window={tightest} named={named} />}
        </MeterTrigger>
      }
    >
      <div className="mb-3 text-sm font-medium">{providerLabel(provider)} plan usage</div>
      <Windows usage={usage} now={now} />
      {stopPercent !== null && <StopLine stop={stop} stopPercent={stopPercent} provider={provider} />}
      <div className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
        The tick in each bar is where usage would be at an even pace. Latest update from {providerLabel(provider)} {timeAgoPhrase(usage.at)}. {USAGE_REFRESH_NOTES[usage.notRefreshed ?? "read"]}
      </div>
      <HistoryButton onClick={() => {
        setOpen(false);
        onOpenHistory();
      }} />
    </TopBarHoverCard>
  );
}

/**
 * A provider with several accounts: the average of the limit that's fullest on average, and on hover each
 * account by itself. "1 of 2" says how many accounts the average has, when some aren't known. The number
 * has the color of the fullest account, which an average can hide.
 */
function AccountsMeter({ provider, accounts, usage, named, stopPercent, onOpenHistory }: MeterProps & { accounts: ProviderAccount[]; usage: ProviderUsage }) {
  useMinuteTick();
  const [open, setOpen] = useState(false);
  const now = Date.now();
  const averages = averageUsage(accounts, usage, now);
  const shown = averages[0] ?? null;
  // Of any limit, not just the one shown.
  const fullest = shown && tightestWindow({ windows: averages.map((a) => a.fullest), at: now })!;
  const stopped = accounts.filter((a) => usable(a) && accountStopped(a.key, usage, stopPercent, now)).map((a) => a.label);
  // Of just one account, it has a pace and a reset time.
  const only = shown?.of === 1 ? shown.fullest : null;
  const partial = shown && shown.known < shown.of ? `${shown.known} of ${shown.of}` : null;
  const name = providerLabel(provider);
  const label = [
    shown ? `${name} plan usage: ${formatPercent(shown.window.utilization)} of the ${usageWindowLabel(shown.window.id).toLowerCase()} limit, ${shown.of > 1 ? `averaged over ${shown.known} of ${shown.of} accounts` : "the only account that's on"}.` : `${name} plan usage isn't known now.`,
    shown && shown.of > 1 && `${accounts.filter(usable).map((a) => {
      const window = usage[a.key]?.windows.find((w) => w.id === shown.window.id && !windowHasReset(w, now));
      return `${a.label}: ${window ? formatPercent(window.utilization) : "unknown"}`;
    }).join(", ")}.`,
    only && only.resetsAt !== null && `Resets in ${timeUntil(only.resetsAt)}.`,
    fullest && level(fullest) !== "normal" && `The fullest account is at ${formatPercent(fullest.utilization)} of its ${usageWindowLabel(fullest.id).toLowerCase()} limit.`,
    stopped.length && `Nimis has stopped threads on ${stopped.join(" and ")}.`,
  ].filter(Boolean).join(" ");
  return (
    <TopBarHoverCard
      label={label}
      open={open}
      onOpenChange={setOpen}
      contentClassName="w-76 p-3.5"
      trigger={shown ? (
        <MeterTrigger provider={provider} named={named} stopped={stopped.length > 0} window={shown.window} fullest={fullest!} pace={only && windowPace(only, now)}>
          {only ? <ResetsIn window={only} named={named} /> : <span className="text-[10px] text-muted-foreground">{partial ?? "avg"}</span>}
        </MeterTrigger>
      ) : <><ProviderLogo provider={provider} /><span className="text-muted-foreground">Unknown</span></>}
    >
      <AccountsCard provider={provider} accounts={accounts} usage={usage} stopPercent={stopPercent} />
      <HistoryButton onClick={() => {
        setOpen(false);
        onOpenHistory();
      }} />
    </TopBarHoverCard>
  );
}

/** The average of each limit, then every account by itself. */
export function AccountsCard({ provider, accounts, usage, stopPercent }: Pick<MeterProps, "provider" | "stopPercent"> & { accounts: ProviderAccount[]; usage: ProviderUsage }) {
  const now = Date.now();
  const averages = averageUsage(accounts, usage, now);
  const paced = accounts.some((a) => usage[a.key]?.windows.some((w) => windowPace(w, now)));
  return (
    <>
      <div className="text-sm font-medium">{providerLabel(provider)} plan usage</div>
      <p className="mt-0.5 text-[11px] text-muted-foreground">
        {averages.length
          ? `${averages[0].of > 1 ? "Average" : accounts.find(usable)!.label}: ${averages.map((a) => `${usageWindowLabel(a.window.id)} ${formatPercent(a.window.utilization)}${a.known < a.of ? ` (${a.known} of ${a.of} accounts)` : ""}`).join(", ")}.`
          : accounts.some(usable) ? "No account has reported usage since its limits last reset." : "Every account is turned off or needs its sign-in checked."}
      </p>
      {accounts.map((account) => {
        const own = usage[account.key];
        const known = !!own?.windows.length;
        // One that can't be used has more to wait for than its limit.
        const stop = usable(account) ? usageStopFor(provider, own, stopPercent, now, account.label) : null;
        return (
          <section key={account.key} aria-label={account.label} className="mt-3 border-t pt-2.5">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold">
              <span className="truncate">{account.label}</span>
              {stop && <OctagonPause className="size-3 shrink-0 text-destructive" />}
              {!usable(account) && <span className="font-normal text-muted-foreground">{unusable(account)}</span>}
            </div>
            {known ? <Windows several usage={own} now={now} /> : <p className="text-[11px] text-muted-foreground">{own?.notRefreshed === "failed" && usable(account) ? USAGE_REFRESH_NOTES.failed : "No usage reported yet."}</p>}
            {stop && <p className="mt-2 text-[11px] text-destructive">{stopText(stop)}</p>}
            {known && (
              <p className={cn("mt-2 text-[11px]", own.notRefreshed === "failed" ? "text-warning" : "text-muted-foreground")}>
                Updated {timeAgoPhrase(own.at)}.{own.notRefreshed && usable(account) ? ` ${USAGE_REFRESH_NOTES[own.notRefreshed]}` : ""}
              </p>
            )}
          </section>
        );
      })}
      {stopPercent !== null && <StopLine each stop={null} stopPercent={stopPercent} provider={provider} />}
      {paced && <p className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">The tick in each bar is where usage would be at an even pace.</p>}
    </>
  );
}

/**
 * Above a composer while nothing can start: why, and until when. Without an `account`, it's about Automatic.
 * `picking` is for a new thread, whose removed account can be swapped for another. Keeps its own minute tick,
 * so it goes once the limit resets.
 */
export function UsageStopBanner({ picking, provider, account, accounts, usage, stopPercent, machine }: { picking?: boolean; provider: ProviderId; account?: AccountKey; accounts: ProviderAccount[] | undefined; usage: ProviderUsage; stopPercent: number | null; /** The linked computer whose usage and settings these are, which doesn't say what accounts it has. */ machine?: string }) {
  useMinuteTick();
  const now = Date.now();
  const removed = picking && account && !accountsOf(provider, accounts).some((a) => a.key === account);
  const stop = machine && usageStopFor(provider, usage[provider], stopPercent, now);
  const why = machine ? stop && stopText(stop, machine) : removed ? PICKED_REMOVED : account ? accountHalted(account, accounts, usage, stopPercent, now) : automaticHalted(provider, accounts, usage, stopPercent, now)?.why;
  if (!why) return null;
  return (
    <div role="status" className="mb-2 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs">
      <OctagonPause className="mt-px size-3.5 shrink-0 text-destructive" />
      <span className="min-w-0 flex-1">{why}</span>
    </div>
  );
}
