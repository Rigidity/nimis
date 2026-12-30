// The user's accounts with each provider (see shared/accounts.ts). An added account is a folder that the
// provider's own CLI is pointed at with CLAUDE_CONFIG_DIR or CODEX_HOME, where it keeps that account's
// sign-in, settings and sessions. Nimis never reads, copies or writes a sign-in: the user signs in with the
// provider's CLI in a terminal, and Nimis asks the provider who that is, before anything runs there.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACCOUNT_LABEL_MAX, accountBlocked, type AccountCheck, type AccountKey, accountProvider, accountsOf, existingAccount,
  isExisting, labelledAccount, type ProviderAccount,
} from "@shared/accounts";
import { agentName, isProviderId, PROVIDER_IDS, type ProviderId, providerLabel } from "@shared/providers";
import { findCodex } from "./codex/rpc";
import type { Store } from "./db";
import { diskPathKey, realPath } from "./git";

/** Who an account is signed in as. Only hashes are kept, enough to tell when that changes. */
export interface Identity {
  user: string;
  /** Null when the provider doesn't say. */
  workspace: string | null;
}

/** Who the provider says is signed in. */
export interface SignedIn extends AccountCheck {
  identity: Identity;
}

/** An added account as a session is started on it. */
export interface AccountLogin {
  key: AccountKey;
  provider: ProviderId;
  label: string;
  /** Its folder, with links resolved. */
  home: string;
  /** Who it has to be signed in as. */
  identity: Identity;
  /** Told when the provider says it isn't, before anything is sent. */
  refused?: (why: string) => void;
}

/** Asks the provider who is signed in: in `home`, or without one, as the existing sign-in. Throws unless it's a subscription. */
export type SignInChecker = (provider: ProviderId, home: string | null, signal: AbortSignal) => Promise<SignedIn>;

interface Saved {
  key: AccountKey;
  label: string;
  automatic: boolean;
  off: boolean;
  identity: Identity | null;
  /** A session found that sign-in gone or changed, so the user has to check it again. */
  recheck?: true;
}

/** The setting that holds the accounts. */
const ACCOUNTS_KEY = "providerAccounts";
/** Asking takes a few seconds, or longer while the provider renews a sign-in. */
const CHECK_TIMEOUT_MS = 30_000;

export function identityOf(user: string, workspace: string | null | undefined): Identity {
  const hash = (text: string) => createHash("sha256").update(text.trim().toLowerCase()).digest("hex");
  return { user: hash(user), workspace: workspace ? hash(workspace) : null };
}

const sameIdentity = (a: Identity, b: Identity) => a.user === b.user && a.workspace === b.workspace;

/** Whether two sign-ins may be the same: the same user, and not two workspaces that are both known. */
function maybeSame(a: Identity, b: Identity): boolean {
  return a.user === b.user && (a.workspace === null || b.workspace === null || a.workspace === b.workspace);
}

/** What accountEnv replaced, as JSON and without SECRETS, for a Nimis that a session on the account starts (see ownEnv). */
const REPLACED_ENV = "NIMIS_ACCOUNT_REPLACED_ENV";
/** These can hold a key. */
const SECRETS = ["ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_IDENTITY_TOKEN", "CODEX_ACCESS_TOKEN"];

/** What in Nimis's own environment would send a session's requests to another server, or with another sign-in, without the CLI saying so. */
export const REDIRECTS: Record<ProviderId, string[]> = {
  claude: ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_UNIX_SOCKET", "ANTHROPIC_PROFILE", "ANTHROPIC_CONFIG_DIR", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "ANTHROPIC_FEDERATION_RULE_ID", "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_CUSTOM_OAUTH_URL", "CLAUDE_CODE_OAUTH_CLIENT_ID", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
  codex: ["OPENAI_BASE_URL", "CODEX_ACCESS_TOKEN", "OPENAI_FEDERATION_RULE_ID", "OPENAI_IDENTITY_TOKEN_FILE", "CODEX_REFRESH_TOKEN_URL_OVERRIDE", "CODEX_SQLITE_HOME", "CODEX_APP_SERVER_CHATGPT_BASE_URL", "CODEX_APP_SERVER_LOGIN_ISSUER", "CODEX_AUTHAPI_BASE_URL"],
};

/** Points the provider's CLI at the account's folder, and away from anything else. */
export function accountEnv(login: Pick<AccountLogin, "provider" | "home"> | undefined): Record<string, string | undefined> {
  if (!login) return {};
  const env = { ...Object.fromEntries(REDIRECTS[login.provider].map((name) => [name, undefined])), [login.provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: login.home };
  return { ...env, [REPLACED_ENV]: JSON.stringify(Object.fromEntries(Object.keys(env).filter((name) => !SECRETS.includes(name)).map((name) => [name, process.env[name] ?? null]))) };
}

/** The environment without what a session on an added account set in it: its folder is no other thread's. */
export function ownEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [REPLACED_ENV]: replaced, ...own } = env;
  for (const [name, value] of Object.entries(replaced ? (JSON.parse(replaced) as Record<string, string | null>) : {})) {
    if (value === null) delete own[name];
    else own[name] = value;
  }
  return own;
}

/**
 * Throws unless `ask`, which asks the provider who is signed in, answers with who the account was when the
 * user checked it. `inProject`: the session took a project's settings too, so what overrides the sign-in may
 * be theirs, and says nothing about the account.
 */
export async function confirmAccount(login: AccountLogin, ask: () => Promise<SignedIn>, inProject = false): Promise<void> {
  const name = labelledAccount(login.provider, login.label);
  const refuse = (why: string): never => {
    const text = `${name}: ${why} Check its sign-in in Settings → General on the computer Nimis runs on.`;
    login.refused?.(text);
    throw new Error(text);
  };
  const found = await ask().catch((err: unknown) => {
    if (!(err instanceof NotSubscription)) throw err;
    if (inProject && err.overridden) throw new Error(`${name}: ${err.message} This project's settings may be what does that.`);
    return refuse(err.message);
  });
  if (!sameIdentity(login.identity, found.identity)) refuse("Someone else is signed in now, so Nimis didn't use it.");
}

const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

export class Accounts {
  constructor(
    private store: Pick<Store, "getValue" | "setSetting">,
    /** Holds a folder for each added account. */
    readonly root: string,
    private check: SignInChecker,
    /** An account turned out not to be signed in as whom the user checked. `wasUsable`: work could run there until now. */
    private onRefused: (key: AccountKey, why: string, wasUsable: boolean) => void = () => {},
  ) {}

  /** How often each account's sign-in passed a check, so an answer from before the last one doesn't count. */
  private passed = new Map<AccountKey, number>();

  private saved(): Saved[] {
    const value = this.store.getValue<unknown>(ACCOUNTS_KEY);
    return (Array.isArray(value) ? (value as Saved[]) : []).filter((a) => isProviderId(String(a?.key).split(":", 1)[0]));
  }

  private save(accounts: Saved[]): void {
    this.store.setSetting(ACCOUNTS_KEY, accounts);
  }

  /** Every provider's accounts, its existing sign-in first, then in the order they were added. */
  list(): ProviderAccount[] {
    const saved = this.saved();
    return PROVIDER_IDS.flatMap((provider) => {
      const existing = saved.find((a) => a.key === provider);
      return [
        { ...existingAccount(provider), ...(existing && { label: existing.label, automatic: existing.automatic, off: existing.off }) },
        ...saved.filter((a) => !isExisting(a.key) && accountProvider(a.key) === provider)
          .map(({ key, label, automatic, off, identity, recheck }): ProviderAccount => ({ key, provider, label, automatic, off, checked: identity !== null && !recheck, ...(recheck && { lost: true }) })),
      ];
    });
  }

  of(provider: ProviderId): ProviderAccount[] {
    return accountsOf(provider, this.list());
  }

  get(key: AccountKey): ProviderAccount | undefined {
    return this.list().find((a) => a.key === key);
  }

  /** Why nothing can run on the account now, or null. Its usage isn't looked at. */
  blocked(key: AccountKey): string | null {
    return accountBlocked(key, this.list());
  }

  /** What a session needs to run on the account: nothing for the existing sign-in. Throws when it can't be used. */
  login(key: AccountKey): AccountLogin | undefined {
    const blocked = this.blocked(key);
    if (blocked) throw new Error(blocked);
    if (isExisting(key)) return undefined;
    const { label, identity } = this.saved().find((a) => a.key === key)!;
    const passed = this.passed.get(key);
    const refused = (why: string) => {
      if (this.passed.get(key) === passed) this.refuse(key, why);
    };
    return { key, provider: accountProvider(key), label, home: this.home(key), identity: identity!, refused };
  }

  /** The folder of an added account that can still be read, whether or not work may run on it. */
  readable(key: AccountKey): string | undefined {
    return isExisting(key) ? undefined : this.home(key);
  }

  /** What a Codex sandbox mustn't read: every added account's folder, those added later too. */
  guarded(): string {
    // Linux's sandbox can only hide a folder that's there.
    if (process.platform === "linux") mkdirSync(this.root, { recursive: true, mode: 0o700 });
    return existsSync(this.root) ? realPath(this.root) : diskPathKey(this.root);
  }

  private home(key: AccountKey): string {
    // The provider names its Keychain entry after the folder, so it's always given the same path.
    return realPath(join(this.root, key.replace(":", "-")));
  }

  add(provider: ProviderId, label: unknown): AccountKey {
    if (!isProviderId(provider)) throw new Error("Unknown provider.");
    const name = this.checkLabel(provider, label);
    const key: AccountKey = `${provider}:${randomBytes(4).toString("hex")}`;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const home = this.home(key);
    mkdirSync(home, { mode: 0o700 });
    // Codex documents a sign-in kept in a file as belonging to its folder, but not one in the system's keyring.
    if (provider === "codex") writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n', { mode: 0o600, flag: "wx" });
    this.save([...this.saved(), { key, label: name, automatic: false, off: false, identity: null }]);
    return key;
  }

  update(key: AccountKey, patch: { label?: unknown; automatic?: unknown; off?: unknown }): void {
    const account = this.mustGet(key);
    for (const field of ["automatic", "off"] as const) if (patch[field] !== undefined && typeof patch[field] !== "boolean") throw new Error("Choose on or off.");
    const saved = this.saved();
    const before = saved.find((a) => a.key === key);
    const next: Saved = {
      ...before,
      key,
      label: patch.label === undefined ? account.label : this.checkLabel(account.provider, patch.label, key),
      automatic: (patch.automatic as boolean | undefined) ?? account.automatic,
      off: (patch.off as boolean | undefined) ?? account.off,
      identity: before?.identity ?? null,
    };
    this.save(before ? saved.map((a) => (a.key === key ? next : a)) : [...saved, next]);
  }

  /** Forgets an added account. Its folder stays, with its sign-in and sessions. */
  remove(key: AccountKey): void {
    if (isExisting(this.mustGet(key).key)) throw new Error("The existing sign-in can't be removed. Turn it off instead.");
    this.save(this.saved().filter((a) => a.key !== key));
  }

  /** Holds an added account until its sign-in is checked again. */
  private refuse(key: AccountKey, why: string): void {
    const wasUsable = !this.blocked(key);
    this.save(this.saved().map((a) => (a.key === key && a.identity ? { ...a, recheck: true } : a)));
    this.onRefused(key, why, wasUsable);
  }

  /** The command the user signs in to an added account with, in their own terminal. */
  signIn(key: AccountKey): string {
    const { provider } = this.mustGet(key);
    if (isExisting(key)) throw new Error(`Sign in to ${providerLabel(provider)} the way you already do.`);
    const folder = this.home(key);
    return provider === "claude" ? `CLAUDE_CONFIG_DIR=${quoted(folder)} CLAUDE_SECURESTORAGE_CONFIG_DIR=${quoted(folder)} claude auth login`
      // With only the Codex app installed, there's no codex command.
      : `CODEX_HOME=${quoted(folder)} ${quoted(findCodex() ?? "codex")} login`;
  }

  /**
   * Asks the provider who the added account is signed in as, and has it stay that for good: its threads, and
   * all that comes from them, are that person's. The first time, refuses one that's already here under another
   * name, as its usage and limits would be counted twice. Later it only has to be who it was, whoever the existing
   * sign-in has become. One that was in use and is refused can't be used until it passes.
   */
  async verify(key: AccountKey): Promise<AccountCheck> {
    const account = this.mustGet(key);
    if (isExisting(key)) throw new Error(`Nimis uses ${agentName(account.provider)}'s existing sign-in as it is.`);
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const ask = (home: string | null) => this.check(account.provider, home, signal).catch((err: unknown) => {
      throw signal.aborted ? new Error(`${agentName(account.provider)} took too long to say who is signed in. Try again.`) : err;
    });
    const { identity, ...found } = await ask(this.home(key)).catch((err: unknown) => {
      if (err instanceof NotSubscription) this.refuse(key, err.message);
      throw err;
    });
    const known = this.saved().find((a) => a.key === key)?.identity;
    const unchanged = !!known && sameIdentity(known, identity);
    // Not signed in, or on an API key, it can't be the same subscription. Anything else has to be known.
    const existing = unchanged ? null : await ask(null).catch((err: unknown) => {
      if (err instanceof NotSubscription) return null;
      throw new Error(`Nimis couldn't tell this account from the existing sign-in. ${err instanceof Error ? err.message : err}`);
    });
    const saved = this.saved();
    const before = saved.find((a) => a.key === key);
    if (!before) throw new Error("That account was removed.");
    const same = unchanged ? undefined : existing && maybeSame(existing.identity, identity) ? this.mustGet(account.provider).label
      : saved.find((a) => a.key !== key && a.identity && accountProvider(a.key) === account.provider && maybeSame(a.identity, identity))?.label;
    const refuse = (why: string): never => {
      this.refuse(key, why);
      throw new Error(why);
    };
    const name = (label: string) => labelledAccount(account.provider, label);
    if (before.identity && !sameIdentity(before.identity, identity)) refuse(`${name(before.label)} is now signed in to another account than the one you added. Sign in to that one again.${same === undefined ? " To use this one too, add it as an account of its own." : ""} If the first sign-in was a mistake, remove this account and add it again.`);
    if (same !== undefined) refuse(`This is the same account as ${name(same)}. Sign in to a different one. Your browser may still be signed in to that one, so sign out there first or use a private window.`);
    this.save(saved.map((a) => (a.key === key ? { ...a, identity, recheck: undefined } : a)));
    this.passed.set(key, (this.passed.get(key) ?? 0) + 1);
    return found;
  }

  private mustGet(key: AccountKey): ProviderAccount {
    const account = this.get(key);
    if (!account) throw new Error("Unknown account.");
    return account;
  }

  private checkLabel(provider: ProviderId, label: unknown, self?: AccountKey): string {
    const name = typeof label === "string" ? label.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim() : "";
    if (!name || name.length > ACCOUNT_LABEL_MAX) throw new Error(`Give the account a name of up to ${ACCOUNT_LABEL_MAX} characters.`);
    if (this.of(provider).some((a) => a.key !== self && a.label.toLowerCase() === name.toLowerCase())) throw new Error(`There's already a ${providerLabel(provider)} account called “${name}”.`);
    return name;
  }
}

/** The provider answered, and it isn't a subscription that's signed in. `overridden`: something in its settings or environment takes the sign-in's place. */
export class NotSubscription extends Error {
  constructor(message: string, readonly overridden = false) {
    super(message);
  }
}
