import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { existingAccount, type ProviderAccount } from "@shared/accounts";
import type { PlanUsage, ProviderUsage } from "@shared/types";
import { DEFAULT_WORKER_MODELS, MAX_WORKER_CHOICES, type WorkerModels } from "@shared/workerModels";
import { WorkerModelsCard } from "./WorkerModelsCard";

const WEEK = 7 * 24 * 3_600_000;
const opus = { model: "claude-opus-5-6", effort: "high" } as const;
const astra = { model: "gpt-6.3-astra", effort: "high" } as const;
const rules: WorkerModels = { ...DEFAULT_WORKER_MODELS, enabled: true, complex: [opus, astra] };
/** Weekly use `used` with `elapsed` of the week gone, reported now. */
const plan = (used: number, elapsed = 0.5, fiveHour?: number): PlanUsage => {
  const now = Date.now();
  const weekly = { id: "seven_day", utilization: used, resetsAt: now + (1 - elapsed) * WEEK, status: "allowed" as const };
  return { windows: fiveHour === undefined ? [weekly] : [{ id: "five_hour", utilization: fiveHour, resetsAt: now + 3_600_000, status: "allowed" }, weekly], at: now };
};
const render = (r: WorkerModels, usage: ProviderUsage, providers: ("claude" | "codex")[] = ["claude", "codex"], stopPercent: number | null = null, accounts?: ProviderAccount[]) =>
  renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(WorkerModelsCard, { rules: r, providers, accounts, usage, stopPercent, onChange: () => {} }) }));
/** Each complex-task row's text, in order. */
const rows = (html: string) => {
  const list = html.slice(html.indexOf('aria-label="Complex tasks choices, in order"'));
  return [...list.slice(0, list.indexOf("</ol>")).matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim());
};

/** The opening tag of the button labelled `label`. */
const button = (html: string, label: string) => html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? "";
const disabled = (html: string, label: string) => button(html, label).includes(' disabled=""');

it("marks the picked choice and shows why each stands where it does", () => {
  // Claude over pace, Codex behind: the second choice is picked.
  const html = render(rules, { claude: plan(0.7), codex: plan(0.2) });
  const [first, second] = rows(html);
  expect(first).toBe("1 Over pace Claude Code's weekly limit is at 70% with 50% of the week gone, over pace");
  expect(second).toBe("2 Picked now Codex's weekly limit is at 20% with 50% of the week gone");
  expect(html).toMatch(/Right now: <\/span>GPT-6.3-Astra at high effort as complex-task choice 2/);
  expect(html).toContain('class="w-24 shrink-0 text-xs text-warning"');
});

it("tells unknown usage from room, and holds a choice back at the usage stop, the only cap", () => {
  // Nearly full late in the week is on pace: with the usage stop off, nothing else holds it back.
  expect(rows(render(rules, { claude: plan(0.95, 0.99) }))[0]).toBe("1 Picked now Claude Code's weekly limit is at 95% with 99% of the week gone");
  const [over, unreported] = rows(render(rules, { claude: plan(0.95, 0.1) }));
  expect(over).toMatch(/^1 Over pace .*over pace$/);
  expect(unreported).toBe("2 Picked now Codex hasn't reported plan usage");
  const [first, second] = rows(render(rules, { claude: plan(0.2), codex: plan(0.1) }));
  expect(first).toMatch(/^1 Picked now/);
  expect(second).toMatch(/^2 Has room Codex's weekly limit is at 10%/);
  expect(rows(render(rules, { claude: plan(0.2) }))[1]).toBe("2 Usage unknown Codex hasn't reported plan usage");
  // With the stop at 90%, a 5-hour limit past it, which the stop itself doesn't watch, passes the choice over.
  const [atStop, next] = rows(render(rules, { claude: plan(0.2, 0.5, 0.95), codex: plan(0.1) }, ["claude", "codex"], 90));
  expect(atStop).toBe("1 At usage stop Claude Code's 5-hour limit is at 95%, at or past the 90% usage stop");
  expect(next).toMatch(/^2 Picked now/);
});

it("still picks one when every choice is over, and none when none can run", () => {
  const [first, second] = rows(render(rules, { claude: plan(0.6), codex: plan(0.8) }));
  expect(first).toMatch(/^1 Picked now .*over pace$/);
  expect(second).toMatch(/^2 Over pace/);
  // Both stopped at a 10% usage stop.
  const stopped = renderToStaticMarkup(
    createElement(TooltipProvider, { children: createElement(WorkerModelsCard, { rules, providers: ["claude", "codex"], usage: { claude: plan(0.2), codex: plan(0.2) }, stopPercent: 10, onChange: () => {} }) }),
  );
  expect(rows(stopped)).toEqual(["1 Can't run Claude Code's work is stopped at its usage limit", "2 Can't run Codex's work is stopped at its usage limit"]);
  expect(stopped).toMatch(/Right now: <\/span>No worker can start/);
});

it("says when it's the account that can't be used, not a usage stop", () => {
  const accounts: ProviderAccount[] = [{ ...existingAccount("claude"), off: true }, existingAccount("codex")];
  expect(rows(render(rules, {}, undefined, 90, accounts))[0]).toBe("1 Can't run Claude Code is turned off. Turn it on in Settings → General on the computer Nimis runs on");
});

it("shows a choice on a provider that's off as unable to run", () => {
  const html = render(rules, { claude: plan(0.7) }, ["claude"]);
  const [first, second] = rows(html);
  expect(first).toMatch(/^1 Picked now/);
  expect(second).toBe("2 Can't run Codex is turned off");
  expect(html).toContain('class="w-24 shrink-0 text-xs text-destructive"');
});

it("offers to add a choice until there are as many as allowed, and disables moves past the ends", () => {
  const html = render(rules, {});
  expect(html).toContain('aria-label="Add a choice to complex tasks"');
  expect(disabled(html, "Move Complex tasks choice 1 up")).toBe(true);
  expect(disabled(html, "Move Complex tasks choice 1 down")).toBe(false);
  expect(disabled(html, "Move Complex tasks choice 2 up")).toBe(false);
  expect(disabled(html, "Move Complex tasks choice 2 down")).toBe(true);
  expect(disabled(html, "Remove Complex tasks choice 1")).toBe(false);
  expect(disabled(html, "Remove Simple tasks choice 1")).toBe(true);
  const full = { ...rules, complex: ["claude-opus-5-6", "gpt-6.3-astra", "claude-sonnet-5-6", "gpt-6-luna"].slice(0, MAX_WORKER_CHOICES).map((model) => ({ ...opus, model })) };
  expect(render(full, {})).not.toContain('aria-label="Add a choice to complex tasks"');
});

it("leaves the cap to the usage stop, with no setting of its own", () => {
  const html = render(rules, {});
  expect(html).not.toContain('id="worker-cap"');
  expect(html).not.toMatch(/% of a limit/);
});
