import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { existingAccount, type ProviderAccount } from "@shared/accounts";
import type { PlanUsage } from "@shared/types";
import { AccountSelect } from "./FormParts";
import { checkedText, ProviderAccounts } from "./ProviderAccounts";
import { AccountsCard } from "./UsageMeter";

// A select's choices only show in a browser.
vi.mock("./OptionSelect", () => ({
  OptionSelect: ({ options }: { options: { label: string; description?: string }[] }) => createElement("ul", null, options.map((o) => createElement("li", { key: o.label }, `${o.label}: ${o.description}`))),
}));

const existing = existingAccount("claude");
const added = (label: string, over: Partial<ProviderAccount> = {}): ProviderAccount => ({ key: `claude:${label}`, provider: "claude", label, automatic: true, off: false, checked: true, ...over });
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ");
const shown = (accounts: ProviderAccount[], remote = false, on = true, stopped?: string) => text(renderToStaticMarkup(createElement(ProviderAccounts, { provider: "claude", accounts, stopped: (key) => key === stopped, on, remote })));

it("lists accounts once there's more than one, or one to turn on again", () => {
  expect(shown([existing]).trim()).toBe("Add Claude Code account");
  expect(shown([{ ...existing, off: true }])).toMatch(/Existing sign-in Turned off/);
  expect(shown([existing, added("Work"), added("New", { checked: false })])).toMatch(/Work Sign-in checked.*Automatic New Sign-in not checked Sign in/);
  expect(shown([existing, added("Work", { checked: false, lost: true })])).toMatch(/Work Sign-in needs checking again Sign in/);
  // Its threads go on with the provider unticked, so they can still be stopped, but no account is added.
  expect(shown([existing, added("Work")], false, false)).toMatch(/Work Sign-in checked. It has its own settings and sessions. Automatic $/);
  expect(shown([existing], false, false)).toBe("");
  // The existing one is whoever that is now, whatever it's called.
  expect(shown([{ ...existing, label: "Mine" }, added("Work")])).toContain("Mine Whoever Claude is signed in as in your terminal. Signing in to another account there changes this one too.");
  expect(shown([{ ...existing, off: true }])).toContain("None can be used now. Turn one on or check its sign-in.");
  expect(shown([existing, added("Work")], false, true, "claude:Work")).toMatch(/Existing sign-in Whoever .*Work Stopped at your usage limit Automatic/);
});

it("offers a stopped account, saying so, but doesn't list it as one Automatic may pick", () => {
  const choices = text(renderToStaticMarkup(createElement(AccountSelect, { provider: "claude", accounts: [existing, added("Work"), added("Off", { off: true })], stopped: (key) => key === "claude:Work", value: undefined, onChange: () => {} })));
  expect(choices).toMatch(/Automatic account: Uses Existing sign-in, the only one it can use now\. The thread then stays on it\. .*Work: Stopped at your usage limit Off: Turned off/);
  const automatic = (over: Partial<Parameters<typeof AccountSelect>[0]>) => text(renderToStaticMarkup(createElement(AccountSelect, { provider: "claude", accounts: [existing, added("Work")], value: undefined, onChange: () => {}, ...over }))).split("Existing sign-in:")[0];
  expect(automatic({ stopped: () => true })).toMatch(/None is ready now\. $/);
  expect(automatic({ accounts: [{ ...existing, automatic: false }, added("Work", { automatic: false })] })).toContain("None is ready now. Pick an account.");
  expect(automatic({ staysOn: "claude:Work" })).toContain("Automatic (stays on Work): Stays on Work, like other work of the thread that set this up.");
  // With that one removed, there's one to pick instead, even if it's the only one left.
  const left = text(renderToStaticMarkup(createElement(AccountSelect, { provider: "claude", accounts: [existing], staysOn: "claude:Work", value: undefined, onChange: () => {} })));
  expect(left).toMatch(/Automatic \(stays on Removed account\): Won't run on an account that was removed\. Pick another\. .*Existing sign-in: Whoever/);
  expect(automatic({ accounts: [existing], staysOn: "claude" })).toBe("");
});

it("is only to read on a phone", () => {
  expect(shown([existing], true)).toBe("");
  const html = renderToStaticMarkup(createElement(ProviderAccounts, { provider: "claude", accounts: [existing, added("Work")], stopped: () => false, on: true, remote: true }));
  expect(text(html)).toMatch(/Work.*Change accounts on the computer Nimis runs on/);
  expect(html).not.toMatch(/More for|Add Claude Code account/);
  const boxes = html.match(/<button[^>]*role="checkbox"[^>]*>/g)!;
  expect(boxes).toHaveLength(2);
  for (const box of boxes) expect(box).toContain(' disabled=""');
});

it("shows every account's own usage, and what isn't known about it", () => {
  const now = Date.now();
  const usage = (utilization: number, over: Partial<PlanUsage> = {}): PlanUsage => ({ windows: [{ id: "seven_day", utilization, resetsAt: now + 86_400_000, status: "allowed" }], at: now, ...over });
  const card = (accounts: ProviderAccount[], all: Record<string, PlanUsage>) => text(renderToStaticMarkup(createElement(AccountsCard, { provider: "claude", accounts, usage: all, stopPercent: 80 })));
  const accounts = [existing, added("Stopped"), added("Stale"), added("New"), added("Broken"), added("Off", { off: true })];
  const all = card(accounts, { claude: usage(0.2), "claude:Stopped": usage(0.9), "claude:Stale": usage(0.4, { notRefreshed: "failed" }), "claude:Broken": { windows: [], at: now, notRefreshed: "failed" }, "claude:Off": usage(0.95, { notRefreshed: "off" }) });
  expect(all).toContain("Average: Weekly 50% (3 of 5 accounts).");
  expect(all).toMatch(/Existing sign-in Weekly 20% used.*Stopped Weekly 90% used.*Nimis stopped Stopped's threads.*Stale Weekly 40% used.*Updated just now\. \S.*New No usage reported yet\. Broken (?!No usage)\S.*Off Turned off Weekly 95% used/);
  // One that's off won't start again when its limit resets.
  expect(all).not.toContain("Nimis stopped Off's");
  const reset = card([existing, added("Work")], { claude: { windows: [{ id: "seven_day", utilization: 0.9, resetsAt: now - 1, status: "allowed" }], at: now - 2 }, "claude:Work": usage(0.5) });
  expect(reset).toMatch(/Weekly 50% \(1 of 2 accounts\).*Existing sign-in Weekly Not known since it reset/);
  expect(reset).not.toContain("0% used Reset");
  expect(card([existing, added("Off", { off: true })], { claude: usage(0.2) })).toContain("usage Existing sign-in: Weekly 20%. Existing");
  expect(card([{ ...existing, off: true }, added("Off", { off: true })], { claude: usage(0.2) })).toContain("Every account is turned off or needs its sign-in checked.");
});

it("says who a check found, and what it takes for work to run there", () => {
  const found = { email: "a@example.com", plan: "max", workspace: null };
  expect(checkedText(added("Work"), found)).toBe("Work is signed in as a@example.com · max.");
  expect(checkedText(added("Work", { automatic: false }), found)).toBe("Work is signed in as a@example.com · max. Tick Automatic for new work to use it, or pick it for a thread.");
  expect(checkedText(added("Work", { off: true }), { email: null, plan: null, workspace: null })).toBe("Work is signed in. Turn it on to use it.");
});
