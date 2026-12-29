import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type AccountKey, existingAccount, type ProviderAccount } from "@shared/accounts";
import { PROVIDER_IDS } from "@shared/providers";
import type { PlanUsage, ProviderUsage } from "@shared/types";
import { accountHalted, automaticHalted, automaticUsage, averageUsage } from "./accountUsage";
import { UsageMeter, UsageStopBanner } from "./UsageMeter";

const defaultAccounts = () => PROVIDER_IDS.map(existingAccount);

const now = Date.now();
const HOUR = 3_600_000;
const existing = existingAccount("claude");
const work: ProviderAccount = { ...existing, key: "claude:work", label: "Work" };
const both = [existing, work];
const plan = (windows: Record<string, number>, over: { resetsAt?: number } & Partial<PlanUsage> = {}): PlanUsage => {
  const { resetsAt = now + 5 * HOUR, ...rest } = over;
  return { at: now, windows: Object.entries(windows).map(([id, utilization]) => ({ id, utilization, resetsAt, status: "allowed" })), ...rest };
};
const averages = (usage: ProviderUsage, accounts = both) => averageUsage(accounts, usage, now).map((a) => [a.window.id, Number(a.window.utilization.toFixed(4)), `${a.known} of ${a.of}`]);

describe("the average of a provider's accounts", () => {
  it("is of each window by itself, fullest first", () => {
    expect(averages({ claude: plan({ five_hour: 0.2, seven_day: 0.5 }), "claude:work": plan({ seven_day: 0.9, five_hour: 0.4 }) }))
      .toEqual([["seven_day", 0.7, "2 of 2"], ["five_hour", 0.3, "2 of 2"]]);
  });

  it("leaves out what isn't known instead of counting it as nothing used", () => {
    expect(averages({ claude: plan({ seven_day: 0.8 }) })).toEqual([["seven_day", 0.8, "1 of 2"]]);
    expect(averages({ claude: plan({ seven_day: 0.8, seven_day_opus: 0.6 }), "claude:work": plan({ seven_day: 0 }) }))
      .toEqual([["seven_day_opus", 0.6, "1 of 2"], ["seven_day", 0.4, "2 of 2"]]);
    // Reset since it was reported: how much is used now isn't known either.
    expect(averages({ claude: plan({ seven_day: 0.8 }), "claude:work": plan({ seven_day: 0.9 }, { resetsAt: now - 1 }) })).toEqual([["seven_day", 0.8, "1 of 2"]]);
    expect(averages({ claude: plan({ seven_day: 0.8 }, { resetsAt: now - 1 }) })).toEqual([]);
  });

  it("is only of accounts that can be used", () => {
    const usage = { claude: plan({ seven_day: 0.2 }), "claude:work": plan({ seven_day: 0.9 }) };
    for (const change of [{ off: true }, { checked: false }]) expect(averages(usage, [existing, { ...work, ...change }])).toEqual([["seven_day", 0.2, "1 of 1"]]);
    // Whether Automatic may use it makes no difference to that.
    expect(averages(usage, [existing, { ...work, automatic: false }])).toEqual([["seven_day", 0.55, "2 of 2"]]);
  });
});

describe("why nothing can start", () => {
  const usage: ProviderUsage = { claude: plan({ seven_day: 0.3 }), "claude:work": plan({ seven_day: 0.95 }) };
  const halted = (key: AccountKey, accounts = both) => accountHalted(key, accounts, usage, 60, now);

  it("goes by each account's own usage, never the average", () => {
    expect(averages(usage)[0][1]).toBeGreaterThan(0.6);
    expect(halted("claude")).toBeNull();
    expect(halted("claude:work")).toMatch(/Claude Code \(Work\)'s threads: its weekly limit is at 95%/);
    expect(automaticHalted("claude", both, usage, 60, now)).toBeNull();
    expect(automaticUsage(["claude", "codex"], [work, existing], usage, 60, now)).toEqual({ claude: usage.claude });
  });

  it("is every account's reason for Automatic, and another one's no help if it isn't ticked", () => {
    const unticked = [{ ...existing, automatic: false }, work];
    expect(automaticHalted("claude", unticked, usage, 60, now)).toMatchObject({ stopped: true, why: expect.stringMatching(/^Every Claude Code account that Automatic can use is stopped, as Settings say to at 60% of the weekly limit\. Claude Code \(Work\) is at 95%/) });
    // The unticked one still has some left, for a thread the user picks it for.
    expect(automaticHalted("claude", unticked, usage, 60, now)!.why).toMatch(/You can also start a thread on another account\.$/);
    expect(automaticHalted("claude", both, usage, 20, now)!.why).toMatch(/raise or turn off that setting\.$/);
    expect(automaticUsage(["claude"], unticked, usage, 60, now)).toEqual({});
    expect(automaticHalted("claude", [{ ...existing, off: true }, { ...work, off: true }], usage, null, now)).toMatchObject({ stopped: false, why: expect.stringMatching(/^No Claude Code account can be used\./) });
    expect(automaticHalted("claude", defaultAccounts(), { claude: plan({ seven_day: 0.7 }) }, 60, now)).toMatchObject({ why: expect.stringMatching(/^Nimis stopped Claude Code's threads/) });
    expect(automaticHalted("claude", undefined, {}, 60, now)).toBeNull();
  });
});

describe("the meter at the top", () => {
  beforeAll(() => void vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) }));
  afterAll(() => void vi.unstubAllGlobals());
  const meter = (usage: ProviderUsage, accounts?: ProviderAccount[], stopPercent: number | null = null) =>
    renderToStaticMarkup(createElement(UsageMeter, { usage, accounts, stopPercent, onOpenHistory: () => {} }));
  const labels = (html: string) => [...html.matchAll(/aria-label="([^"]*plan usage[^"]*)"/g)].map((m) => m[1]);

  it("shows the average of several accounts, and how many it's of when some aren't known", () => {
    const usage = { claude: plan({ seven_day: 0.2 }), "claude:work": plan({ seven_day: 0.6 }) };
    expect(labels(meter(usage, both))).toEqual(["Claude Code plan usage: 40% of the weekly limit, averaged over 2 of 2 accounts. Existing sign-in: 20%, Work: 60%."]);
    expect(meter(usage, both)).toMatch(/40%.*avg/);
    expect(meter({ "claude:work": usage["claude:work"] }, both)).toMatch(/60%.*1 of 2/);
    expect(labels(meter({ "claude:work": usage["claude:work"] }, both))[0]).toContain("Existing sign-in: unknown, Work: 60%.");
  });

  it("warns about the fullest account, whichever limit that's of", () => {
    const usage = { claude: plan({ five_hour: 0.1, seven_day: 0.5 }), "claude:work": plan({ five_hour: 0.95, seven_day: 0.6 }) };
    const html = meter(usage, both);
    expect(labels(html)[0]).toMatch(/: 55% of the weekly limit, .* The fullest account is at 95% of its 5-hour limit\./);
    expect(html).toContain("text-destructive");
    const calm = meter({ ...usage, "claude:work": plan({ five_hour: 0.2, seven_day: 0.6 }) }, both);
    expect(calm).not.toMatch(/fullest|text-destructive/);
  });

  it("says it isn't known rather than 0% when nothing is", () => {
    const html = meter({ claude: plan({ seven_day: 0.2 }, { resetsAt: now - 1 }) }, both);
    expect(labels(html)).toEqual(["Claude Code plan usage isn&#x27;t known now."]);
    expect(html).not.toContain("0%");
  });

  it("names the accounts whose threads are stopped", () => {
    expect(labels(meter({ claude: plan({ seven_day: 0.2 }), "claude:work": plan({ seven_day: 0.6 }) }, both, 50))[0]).toContain("Nimis has stopped threads on Work.");
  });

  it("is as it was with one account, whether or not the host lists accounts", () => {
    const usage = { claude: plan({ seven_day: 0.2 }) };
    expect(labels(meter(usage, defaultAccounts()))[0]).toMatch(/^Claude Code plan usage: 20% of the weekly limit\./);
    // The bar's pace moves with the clock.
    const still = (html: string) => html.replace(/style="[^"]*"/g, "");
    expect(still(meter(usage, defaultAccounts()))).toBe(still(meter(usage)));
    expect(meter({}, both)).toBe("");
  });
});

it("tells the composer about the thread's own account, or about Automatic's", () => {
  const usage: ProviderUsage = { claude: plan({ seven_day: 0.3 }), "claude:work": plan({ seven_day: 0.95 }) };
  const banner = (account?: AccountKey) => renderToStaticMarkup(createElement(UsageStopBanner, { provider: "claude", account, accounts: both, usage, stopPercent: 60 }));
  expect(banner("claude:work")).toContain("(Work)");
  expect(banner("claude")).toBe("");
  expect(banner()).toBe("");
});
