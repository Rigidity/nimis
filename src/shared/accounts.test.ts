import { describe, expect, it, vi } from "vitest";
import { accountBlocked, type AccountKey, accountName, accountProvider, automaticAccount, existingAccount, pickedFor, type ProviderAccount } from "./accounts";
import { PROVIDER_IDS } from "./providers";

const defaultAccounts = () => PROVIDER_IDS.map(existingAccount);

const work: ProviderAccount = { key: "claude:work", provider: "claude", label: "Work", automatic: true, off: false, checked: true };
const spare: ProviderAccount = { ...work, key: "claude:spare", label: "Spare" };
const existing = existingAccount("claude");
const all = [existing, work, spare];
const pick = (accounts: ProviderAccount[], load: Partial<Record<AccountKey, number>> = {}, stopped: AccountKey[] = []) =>
  automaticAccount(accounts, (key) => load[key] ?? 0, (key) => stopped.includes(key));

describe("the account Automatic picks", () => {
  it("is the one with the fewest threads working, or the first listed of those", () => {
    expect(pick(all)).toBe("claude");
    expect(pick(all, { claude: 1 })).toBe("claude:work");
    expect(pick(all, { claude: 2, "claude:work": 1, "claude:spare": 1 })).toBe("claude:work");
    expect(pick(all, { claude: 2, "claude:work": 2, "claude:spare": 1 })).toBe("claude:spare");
  });

  it("is never one that's stopped, unticked, off or unchecked, however idle", () => {
    const busy = { claude: 5 };
    expect(pick([existing, work], busy, ["claude:work"])).toBe("claude");
    for (const change of [{ automatic: false }, { off: true }, { checked: false }]) expect(pick([existing, { ...work, ...change }], busy)).toBe("claude");
  });

  it("is none when every ticked one is stopped or can't be used, rather than an unticked one", () => {
    expect(pick([existing, work], {}, ["claude", "claude:work"])).toBeNull();
    expect(pick([{ ...existing, automatic: false }, work], {}, ["claude:work"])).toBeNull();
    expect(pick([{ ...existing, automatic: false }, { ...work, off: true }])).toBeNull();
  });

  it("doesn't need to know what's running with only one to pick", () => {
    const load = vi.fn(() => 0);
    expect(automaticAccount([existing], load, () => false)).toBe("claude");
    expect(automaticAccount(all, load, (key) => key !== "claude:spare")).toBe("claude:spare");
    expect(load).not.toHaveBeenCalled();
  });

  it("is none when nothing is ticked, unless there's only the existing sign-in", () => {
    expect(pick([{ ...existing, automatic: false }, { ...work, automatic: false }])).toBeNull();
    expect(pick([{ ...existing, automatic: false }])).toBe("claude");
  });
});

it("names an account only once its provider has more than one", () => {
  expect(accountName("claude", undefined)).toBe("Claude Code");
  expect(accountName("claude", defaultAccounts())).toBe("Claude Code");
  expect(accountName("claude", all)).toBe("Claude Code (Existing sign-in)");
  expect(accountName("claude:work", all)).toBe("Claude Code (Work)");
  expect(accountName("codex", all)).toBe("Codex");
  expect(accountName("codex:gone", all)).toBe("Codex (removed account)");
});

it("says why an account can't be used", () => {
  expect(accountBlocked("claude", undefined)).toBeNull();
  expect(accountBlocked("claude:work", all)).toBeNull();
  expect(accountBlocked("claude:gone", all)).toMatch(/was removed/);
  expect(accountBlocked("claude:work", [existing, { ...work, off: true }])).toBe("Claude Code (Work) is turned off. Turn it on in Settings → General on the computer Nimis runs on.");
  expect(accountBlocked("claude:work", [existing, { ...work, checked: false }])).toMatch(/needs its sign-in checked/);
});

it("reads the provider from a key and refuses any other", () => {
  expect(accountProvider("codex:1a2b")).toBe("codex");
  expect(() => accountProvider("other:1" as AccountKey)).toThrow("Unknown account.");
});

it("a picked account counts only for its own provider's work", () => {
  expect(pickedFor("claude", "claude:work")).toBe("claude:work");
  expect(pickedFor("claude", "claude")).toBe("claude");
  expect(pickedFor("codex", "claude:work")).toBeUndefined();
  for (const none of ["", undefined] as const) expect(pickedFor("claude", none)).toBeUndefined();
});
