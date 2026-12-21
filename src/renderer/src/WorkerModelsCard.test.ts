import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { PlanUsage, ProviderUsage } from "@shared/types";
import { DEFAULT_WORKER_MODELS, MAX_WORKER_CHOICES, type WorkerModels } from "@shared/workerModels";
import { WorkerModelsCard } from "./WorkerModelsCard";

const WEEK = 7 * 24 * 3_600_000;
const opus = { model: "claude-opus-5-6", effort: "high" } as const;
const astra = { model: "gpt-6.3-astra", effort: "high" } as const;
const rules: WorkerModels = { ...DEFAULT_WORKER_MODELS, enabled: true, complex: [opus, astra], capPercent: 90 };
/** Weekly use `used` with `elapsed` of the week gone, reported now. */
const plan = (used: number, elapsed = 0.5): PlanUsage => {
  const now = Date.now();
  return { windows: [{ id: "seven_day", utilization: used, resetsAt: now + (1 - elapsed) * WEEK, status: "allowed" }], at: now };
};
const render = (r: WorkerModels, usage: ProviderUsage, providers: ("claude" | "codex")[] = ["claude", "codex"]) =>
  renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(WorkerModelsCard, { rules: r, providers, usage, stopPercent: null, onChange: () => {} }) }));
/** Each complex-task row's text, in order. */
const rows = (html: string) => {
  const list = html.slice(html.indexOf('aria-label="Complex tasks choices, in order"'));
  return [...list.slice(0, list.indexOf("</ol>")).matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim());
};

it("marks the picked choice and why the others were passed over", () => {
  // Claude over pace, Codex behind: the second choice is picked.
  const html = render(rules, { claude: plan(0.7), codex: plan(0.2) });
  const [first, second] = rows(html);
  expect(first).toMatch(/^1 .*Over pace : Claude Code's weekly limit is at 70% with 50% of the week gone, over pace/);
  expect(second).toMatch(/^2 .*Picked now : Codex's weekly limit is at 20%/);
  expect(html).toMatch(/Right now: <\/span>GPT-6.3-Astra at high effort as complex-task choice 2/);
  expect(html).toContain('class="w-24 shrink-0 text-xs text-warning"');
});

it("tells the cap from pace, and unknown usage from room", () => {
  const [capped, unknown] = rows(render(rules, { claude: plan(0.95, 0.99) }));
  expect(capped).toMatch(/At the cap : .*at or past the 90% cap/);
  expect(unknown).toMatch(/Picked now : Codex hasn't reported plan usage/);
  const [first, second] = rows(render(rules, { claude: plan(0.2), codex: plan(0.1) }));
  expect(first).toMatch(/Picked now/);
  expect(second).toMatch(/Has room : Codex's weekly limit is at 10%/);
});

it("shows a choice on a provider that's off as unable to run", () => {
  const html = render(rules, { claude: plan(0.7) }, ["claude"]);
  const [first, second] = rows(html);
  expect(first).toMatch(/Picked now/);
  expect(second).toMatch(/Can't run : Codex is turned off/);
  expect(html).toContain('class="w-24 shrink-0 text-xs text-destructive"');
});

it("offers to add a choice until there are as many as allowed, and keeps the ends' moves disabled", () => {
  const html = render(rules, {});
  expect(html).toContain('aria-label="Add a complex-task choice"');
  expect(html).toMatch(/aria-label="Move Complex tasks choice 1 up"[^>]*disabled|disabled[^>]*aria-label="Move Complex tasks choice 1 up"/);
  expect(html).toMatch(/aria-label="Move Complex tasks choice 2 down"[^>]*disabled|disabled[^>]*aria-label="Move Complex tasks choice 2 down"/);
  expect(html).toMatch(/aria-label="Remove Simple tasks choice 1"[^>]*disabled|disabled[^>]*aria-label="Remove Simple tasks choice 1"/);
  const full = { ...rules, complex: Array.from({ length: MAX_WORKER_CHOICES }, (_, i) => ({ ...opus, model: ["claude-opus-5-6", "gpt-6.3-astra", "claude-sonnet-5-6", "gpt-6-luna"][i] })) };
  expect(render(full, {})).not.toContain('aria-label="Add a complex-task choice"');
});
