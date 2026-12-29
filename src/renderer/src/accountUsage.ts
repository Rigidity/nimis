// Plan usage across a provider's accounts, for showing. Whether work stops is always decided for each
// account by itself (see usageStopFor), never by an average.

import { type AccountKey, accountBlocked, accountName, accountProvider, accountsOf, automaticBlocked, automaticChoices, type ProviderAccount, usable } from "@shared/accounts";
import type { ProviderId } from "@shared/providers";
import { describeUsageStop, type PlanUsage, type ProviderUsage, tightestWindow, type UsageStop, usageStopFor, type UsageWindow, windowHasReset } from "@shared/types";
import { timeUntil } from "./time";

/** One usage window averaged over the accounts whose usage of it is known. */
export interface AverageWindow {
  window: UsageWindow;
  /** The account's that's closest to it. */
  fullest: UsageWindow;
  /** How many accounts that is, out of how many. */
  known: number;
  of: number;
}

/**
 * The mean of each window over a provider's accounts that are on. One that hasn't reported a window, or
 * whose window has reset since it did, isn't known, so it's left out rather than counted as nothing used.
 */
export function averageUsage(accounts: readonly ProviderAccount[], usage: ProviderUsage, now: number): AverageWindow[] {
  const on = accounts.filter(usable);
  const windows = new Map<string, UsageWindow[]>();
  for (const { key } of on) {
    for (const w of usage[key]?.windows ?? []) if (!windowHasReset(w, now)) windows.set(w.id, [...(windows.get(w.id) ?? []), w]);
  }
  return [...windows].map(([id, known]) => ({
    // Each account's resets at its own time, so an average has no reset time or pace.
    window: { id, utilization: known.reduce((sum, w) => sum + w.utilization, 0) / known.length, resetsAt: null, status: "allowed" },
    fullest: tightestWindow({ windows: known, at: now })!,
    known: known.length,
    of: on.length,
  })).sort((a, b) => b.window.utilization - a.window.utilization);
}

/** describeUsageStop, with how long until the limit resets. */
export const stopText = (stop: UsageStop, machine?: string) => describeUsageStop(stop, stop.liftsAt !== null ? timeUntil(stop.liftsAt) : undefined, machine);

const stopOf = (key: AccountKey, accounts: readonly ProviderAccount[] | undefined, usage: ProviderUsage, percent: number | null, now: number) =>
  usageStopFor(accountProvider(key), usage[key], percent, now, accountName(key, accounts));

/** Whether the user's own usage limit has stopped the account. */
export const accountStopped = (key: AccountKey, usage: ProviderUsage, percent: number | null, now: number): boolean =>
  stopOf(key, undefined, usage, percent, now) !== null;

/** Why nothing can start on the account now, as the backend decides it, or null. */
export function accountHalted(key: AccountKey, accounts: readonly ProviderAccount[] | undefined, usage: ProviderUsage, percent: number | null, now: number): string | null {
  const stop = stopOf(key, accounts, usage, percent, now);
  return accountBlocked(key, accounts) ?? (stop && stopText(stop));
}

/** Why Automatic has no account of the provider to pick now, or null when it has one. */
export function automaticHalted(provider: ProviderId, accounts: readonly ProviderAccount[] | undefined, usage: ProviderUsage, percent: number | null, now: number): ReturnType<typeof automaticBlocked> {
  return automaticBlocked(provider, accounts, (key) => stopOf(key, accounts, usage, percent, now), timeUntil);
}

/** The usage Automatic would go by for each provider now, as far as this page knows: of the first account it could pick. */
export function automaticUsage(providers: readonly ProviderId[], accounts: readonly ProviderAccount[] | undefined, usage: ProviderUsage, percent: number | null, now: number): Partial<Record<ProviderId, PlanUsage>> {
  return Object.fromEntries(providers.flatMap((provider) => {
    const account = automaticChoices(accountsOf(provider, accounts)).find((a) => !accountStopped(a.key, usage, percent, now));
    const found = account && usage[account.key];
    return found ? [[provider, found]] : [];
  }));
}
