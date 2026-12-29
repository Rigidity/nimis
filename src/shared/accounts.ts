// More than one sign-in per provider. A provider's existing sign-in, the one its own CLI uses, is always
// there; the user can add others, each in a folder of its own that only that provider's CLI signs in to.

import { type ProviderId, isProviderId, providerLabel } from "./providers";
import { describeUsageStop, formatPercent, type UsageStop } from "./types";

/** An account: the provider's id for its existing sign-in, or that and an id for an added one. */
export type AccountKey = ProviderId | `${ProviderId}:${string}`;

export interface ProviderAccount {
  key: AccountKey;
  provider: ProviderId;
  label: string;
  /**
   * Automatic may give new threads to it. The user ticks accounts that are interchangeable to them: the
   * same work may go to any of them.
   */
  automatic: boolean;
  /** Turned off: nothing runs on it until it's turned on again. */
  off: boolean;
  /**
   * Nimis has checked who it's signed in as, without which nothing runs on it. False again once a session
   * finds that sign-in gone or changed. Always true for the existing sign-in.
   */
  checked: boolean;
  /** It was checked, and has since turned out to be signed out or signed in as someone else. */
  lost?: true;
}

/** What checking an account's sign-in found, to show once. Never stored. */
export interface AccountCheck {
  email: string | null;
  plan: string | null;
  workspace: string | null;
}

export const ACCOUNT_LABEL_MAX = 40;
const EXISTING_LABEL = "Existing sign-in";

export function accountProvider(key: AccountKey): ProviderId {
  const id = key.split(":", 1)[0];
  if (!isProviderId(id)) throw new Error("Unknown account.");
  return id;
}

/** Whether it's the sign-in the provider's own CLI uses. */
export const isExisting = (key: AccountKey): boolean => isProviderId(key);

/** The account a thread runs on. */
export const threadAccount = (thread: { provider: ProviderId; account?: AccountKey }): AccountKey => thread.account ?? thread.provider;

/** A provider's accounts, or just its existing sign-in from a host that doesn't list any. */
export function accountsOf(provider: ProviderId, accounts: readonly ProviderAccount[] | undefined): ProviderAccount[] {
  const own = (accounts ?? []).filter((a) => a.provider === provider);
  return own.length ? own : [existingAccount(provider)];
}

export const existingAccount = (provider: ProviderId): ProviderAccount =>
  ({ key: provider, provider, label: EXISTING_LABEL, automatic: true, off: false, checked: true });

/** The account picked for something, if it's one of the provider that will run it. Another's is only remembered. */
export const pickedFor = (provider: ProviderId, picked: AccountKey | "" | undefined): AccountKey | undefined =>
  picked && accountProvider(picked) === provider ? picked : undefined;

/** What the user calls the account. */
export const accountLabel = (key: AccountKey, accounts: readonly ProviderAccount[] | undefined): string =>
  accountsOf(accountProvider(key), accounts).find((a) => a.key === key)?.label ?? "Removed account";

/**
 * A provider's account by its label: "Codex (Work)". Parentheses in the label that don't pair up are left out, so
 * that what is told to other computers can leave out the whole label (see withoutAccountNames).
 */
export const labelledAccount = (provider: ProviderId, label: string): string =>
  `${providerLabel(provider)} (${/^(?:[^()]|\([^()]*\))*$/.test(label) ? label : label.replace(/[()]/g, "")})`;

/** The account's name after its provider's, or just the provider's while it has only one: "Codex (Work)". */
export function accountName(key: AccountKey, accounts: readonly ProviderAccount[] | undefined): string {
  const provider = accountProvider(key);
  const own = accountsOf(provider, accounts);
  if (own.length < 2 && isExisting(key)) return providerLabel(provider);
  return labelledAccount(provider, own.find((a) => a.key === key)?.label ?? "removed account");
}

/** Whether work may run on it. */
export const usable = (a: ProviderAccount): boolean => a.checked && !a.off;

/** Why work can't run on it, in a few words, or null when it can. */
export const unusable = (a: ProviderAccount): string | null => (a.off ? "Turned off" : a.lost ? "Sign-in needs checking again" : a.checked ? null : "Sign-in not checked");

/** Why nothing starts on it now, in a few words, or null when it can. `stopped`: the user's own usage limit has stopped it. */
export const problemOf = (a: ProviderAccount, stopped: boolean): string | null => unusable(a) ?? (stopped ? "Stopped at your usage limit" : null);

/** What work that has to stay on a removed account says: its threads and queues, and what they'd start. */
export const ACCOUNT_REMOVED = "account this work was on was removed from Nimis. Start it again in a new thread.";
/** What a new thread, a schedule or a page about to make one says when the account it was set to is gone. */
export const PICKED_REMOVED = "The account this was set to use was removed. Pick another, or Automatic.";

/** Why nothing can run on the account now, or null. Its usage isn't looked at. */
export function accountBlocked(key: AccountKey, accounts: readonly ProviderAccount[] | undefined): string | null {
  const provider = accountProvider(key);
  const account = accountsOf(provider, accounts).find((a) => a.key === key);
  if (!account) return `The ${providerLabel(provider)} ${ACCOUNT_REMOVED}`;
  const name = accountName(key, accounts);
  if (account.off) return `${name} is turned off. Turn it on in Settings → General on the computer Nimis runs on.`;
  return account.checked ? null : `${name} needs its sign-in checked first, in Settings → General on the computer Nimis runs on.`;
}

/**
 * The account Automatic gives a new thread: of the ticked ones that are ready and that the user's own
 * usage limit hasn't stopped, the one with the fewest threads working, or the first listed of those.
 * How much of a plan is used, and whether its provider refuses more, never counts. Null when every one
 * of them is stopped or not ready, or none is ticked.
 */
export function automaticAccount(accounts: readonly ProviderAccount[], load: (key: AccountKey) => number, stopped: (key: AccountKey) => boolean): AccountKey | null {
  const ready = automaticChoices(accounts).map((a) => a.key).filter((key) => !stopped(key));
  if (ready.length < 2) return ready[0] ?? null;
  const loads = ready.map(load);
  return ready[loads.indexOf(Math.min(...loads))];
}

/** The accounts of a provider that Automatic's work could go to, ready or not: the ticked ones, or the only one there is. */
export const automaticPool = (accounts: readonly ProviderAccount[]): readonly ProviderAccount[] => (accounts.length < 2 ? accounts : accounts.filter((a) => a.automatic));

/** The accounts Automatic picks from, whether or not they're stopped now. */
export const automaticChoices = (accounts: readonly ProviderAccount[]): ProviderAccount[] => automaticPool(accounts).filter(usable);

/**
 * Why Automatic has no account of the provider to pick now, or null when it has one. `stopOf` is an account's
 * usage stop, and `resetsIn` how the page says when a limit resets. `stopped`: only usage stops are in the way.
 */
export function automaticBlocked(provider: ProviderId, accounts: readonly ProviderAccount[] | undefined, stopOf: (key: AccountKey) => UsageStop | null, resetsIn?: (at: number) => string): { why: string; stopped: boolean } | null {
  const own = accountsOf(provider, accounts);
  const until = (stop: UsageStop) => (stop.liftsAt !== null ? resetsIn?.(stop.liftsAt) : undefined);
  if (own.length < 2) {
    const blocked = accountBlocked(own[0].key, accounts);
    const stop = stopOf(own[0].key);
    return blocked ? { why: blocked, stopped: false } : stop && { why: describeUsageStop(stop, until(stop)), stopped: true };
  }
  const name = providerLabel(provider);
  const choices = automaticChoices(own);
  if (!choices.length) {
    return { stopped: false, why: own.some(usable) ? `Automatic has no ${name} account that's ready. Start a thread on one you pick, or tick one in Settings → General on the computer Nimis runs on.`
      : `No ${name} account can be used. Turn one on or check its sign-in in Settings → General on the computer Nimis runs on.` };
  }
  const stops = choices.map((a) => stopOf(a.key));
  if (!stops.every((s) => s !== null)) return null;
  const each = stops.map((stop, i) => `${accountName(choices[i].key, accounts)} is at ${formatPercent(stop.window.utilization)}${until(stop) ? `, and resets in ${until(stop)}` : ""}`);
  return { stopped: true, why: `Every ${name} account that Automatic can use is stopped, as Settings say to at ${stops[0].percent}% of the weekly limit. ${each.join(". ")}. New work can start when one resets, or when you raise or turn off that setting.${own.some((a) => usable(a) && !choices.includes(a) && !stopOf(a.key)) ? " You can also start a thread on another account." : ""}` };
}
