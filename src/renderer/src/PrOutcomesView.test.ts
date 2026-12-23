import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { PrOutcome } from "@shared/prOutcomes";
import { formatAmount, PrOutcomesView } from "./PrOutcomesView";

const pr = (n: number, patch: Partial<PrOutcome> = {}): PrOutcome => ({
  ref: `o/r#${n}`, url: `https://github.com/o/r/pull/${n}`, title: `Change ${n}`, mergedAt: 0, partial: false, reviewRounds: null, fixedBy: [],
  work: [{ provider: "claude", model: "claude-opus-5-6", role: "implementing", amount: 4 }], ...patch,
});
const text = (prs: PrOutcome[]) =>
  renderToStaticMarkup(createElement(PrOutcomesView, { prs, days: 30 })).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

it("says how many PRs each figure covers, and what isn't known", () => {
  const shown = text([pr(1, { reviewRounds: 3, fixedBy: ["o/r#2", "o/r#4"] }), pr(2, { work: [{ provider: "claude", model: "claude-haiku-5-5", role: "implementing", amount: 9 }], partial: true }), pr(3, { work: [], partial: true })]);
  expect(shown).toContain("Opus 5.6 $4.00 over 1 PR 3.0 over 1 PR 1 of 1 PR");
  expect(shown).toContain("Haiku 5.5 Unknown Not reported 0 of 1 PR");
  expect(shown).toContain("3 merged PRs");
  expect(shown).toContain("3 review rounds · Fixed later by o/r#2, o/r#4");
  expect(shown).toContain("Review rounds not reported · Some usage not recorded by model");
  expect(shown.match(/Usage unknown/g)).toHaveLength(1);
  expect(shown).toContain("don't compare models directly");
  expect(shown).toContain("A turn's usage is split evenly between its thread's open PRs");
});

it("keeps dollars and tokens apart, and a review out of the averages", () => {
  const work: PrOutcome["work"] = [
    { provider: "claude", model: "claude-opus-5-6", role: "implementing", amount: 1 },
    { provider: "codex", model: "gpt-6.3-astra", role: "implementing", amount: 1_250_000 },
    { provider: "claude", model: "claude-haiku-5-5", role: "reviewing", amount: 0.2 },
  ];
  const shown = text([pr(1, { work, title: null })]);
  expect(shown).toContain("Opus 5.6 $1.00");
  expect(shown).toMatch(/1\.3M tokens over 1 PR Not reported 0 of 1 PR/);
  expect(shown).toContain("Haiku 5.5 $0.20 reviewing");
  expect(shown.split("merged PR")[0]).not.toContain("Haiku");
  expect(formatAmount("codex", 900)).toBe("900 tokens");
});

it("counts a PR that wasn't reviewed as 0 rounds, not as unknown", () => {
  const shown = text([pr(1, { reviewRounds: 0 }), pr(2, { reviewRounds: 3 }), pr(4)]);
  expect(shown).toContain("1.5 over 2 PRs");
  expect(shown).toContain("0 review rounds");
});

it("explains an empty range", () => {
  expect(text([])).toContain("No merged PRs recorded in these 30 days.");
});
