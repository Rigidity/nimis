import { describe, expect, it } from "vitest";
import type { PlanUsage, ProviderUsage } from "./types";
import { checkWorkerModels, chooseWorkerModel, DEFAULT_WORKER_MODELS, type WorkerConditions, type WorkerModels } from "./workerModels";

const now = 1_000_000;
const rules: WorkerModels = {
  ...DEFAULT_WORKER_MODELS,
  enabled: true,
  simple: { model: "claude-sonnet-5-5", effort: "medium" },
  complex: { model: "claude-opus-5-5", effort: "high" },
  allowedModels: ["claude-sonnet-5-5", "claude-opus-5-5", "gpt-6-luna"],
  minEffort: "low",
  maxEffort: "high",
  budgetPercent: 70,
};
const plan = (utilization: number, resetsAt: number | null = now + 1000): PlanUsage => ({
  windows: [{ id: "five_hour", utilization, resetsAt, status: "allowed" }],
  at: now,
});
const at = (usage: ProviderUsage, unavailable: WorkerConditions["unavailable"] = () => null): WorkerConditions => ({ usage, unavailable, now });

describe("chooseWorkerModel", () => {
  it("gives each complexity its choice while under budget, saying why", () => {
    const c = at({ claude: plan(0.5) });
    expect(chooseWorkerModel(rules, { complexity: "simple" }, c)).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-5",
      effort: "medium",
      fellBack: false,
    });
    const complex = chooseWorkerModel(rules, { complexity: "complex" }, c);
    expect(complex).toMatchObject({
      ok: true,
      model: "claude-opus-5-5",
      effort: "high",
      provider: "claude",
      fellBack: false,
    });
    expect(complex.why).toBe("Opus 5.5 at high effort for a complex task (Claude Code's 5-hour limit is at 50%, under the 70% worker budget).");
  });

  it("honours overrides within the rules and refuses those outside them", () => {
    const c = at({ claude: plan(0.1) });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-opus-5-5", effort: "low" }, c)).toMatchObject({
      ok: true,
      model: "claude-opus-5-5",
      effort: "low",
      why: expect.stringMatching(/as asked/),
    });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-fable-5-2" }, c)).toMatchObject({
      ok: false,
      why: expect.stringMatching(/Fable 5.2 isn't one of the models workers may use/),
    });
    expect(chooseWorkerModel(rules, { complexity: "complex", effort: "max" }, c)).toMatchObject({
      ok: false,
      why: expect.stringMatching(/from low to high effort, not max/),
    });
    // An empty override is none; spaces around one are dropped.
    expect(chooseWorkerModel({ ...rules, allowedModels: [] }, { complexity: "simple", model: "  " }, c)).toMatchObject({ ok: true, model: "claude-sonnet-5-5", why: expect.stringMatching(/for a simple task/) });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: " claude-opus-5-5 " }, c)).toMatchObject({ ok: true, model: "claude-opus-5-5" });
    // Any model is allowed with an empty list.
    expect(chooseWorkerModel({ ...rules, allowedModels: [] }, { complexity: "simple", model: "claude-fable-5-2" }, c)).toMatchObject({ ok: true, model: "claude-fable-5-2" });
  });

  it("falls back to the simple choice at the budget, or when usage is unknown, and pauses when that's spent too", () => {
    const over = chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.7) }));
    expect(over).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-5",
      effort: "medium",
      fellBack: true,
      why: expect.stringMatching(/the fallback, in place of Opus 5.5 at high effort: Claude Code's 5-hour limit is at 70%, at or past the 70% worker budget/),
    });
    // An override is no way around the budget.
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-opus-5-5" }, at({ claude: plan(0.9) }))).toMatchObject({ ok: true, model: "claude-sonnet-5-5", fellBack: true });
    // Unknown usage: the simple choice only, which is fine on its own.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({}))).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-5",
      fellBack: true,
      why: expect.stringMatching(/hasn't reported plan usage/),
    });
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({}))).toMatchObject({ ok: true, model: "claude-sonnet-5-5", fellBack: false });
    // Past the budget, the simple choice still runs, saying where usage stands.
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({ claude: plan(0.95) }))).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-5",
      fellBack: false,
      why: expect.stringMatching(/at 95%, at or past the 70% worker budget/),
    });
    // Exhausted: nothing starts, simple or complex.
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({ claude: plan(1) }))).toMatchObject({
      ok: false,
      why: expect.stringMatching(/^No worker can start: .*100%, used up/),
    });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(1) }))).toMatchObject({
      ok: false,
      why: expect.stringMatching(/the fallback, Sonnet 5.5 at medium effort, can't run either/),
    });
    const rejected: PlanUsage = {
      windows: [
        {
          id: "seven_day",
          utilization: 0.4,
          resetsAt: now + 1000,
          status: "rejected",
        },
      ],
      at: now,
    };
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({ claude: rejected }))).toMatchObject({ ok: false });
    // A window that has reset since the report counts as empty again.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.95, now - 1) }))).toMatchObject({ ok: true, model: "claude-opus-5-5" });
  });

  it("falls back across providers, checking the fallback's own budget and availability", () => {
    const codexFallback = {
      ...rules,
      simple: { model: "gpt-6-luna", effort: "low" as const },
    };
    expect(chooseWorkerModel(codexFallback, { complexity: "complex" }, at({ claude: plan(0.8), codex: plan(0.1) }))).toMatchObject({
      ok: true,
      model: "gpt-6-luna",
      provider: "codex",
      fellBack: true,
    });
    expect(chooseWorkerModel(codexFallback, { complexity: "complex" }, at({ claude: plan(0.8), codex: plan(1) }))).toMatchObject({ ok: false });
    const codexOff = (p: string) => (p === "codex" ? "Codex is turned off" : null);
    expect(chooseWorkerModel(codexFallback, { complexity: "complex" }, at({ claude: plan(0.8) }, codexOff))).toMatchObject({
      ok: false,
      why: expect.stringMatching(/can't run either: Codex is turned off/),
    });
  });

  it("falls back when the chosen provider is unavailable, and pauses when the fallback's is too", () => {
    const codexComplex = {
      ...rules,
      complex: { model: "gpt-6-luna", effort: "high" as const },
    };
    const codexMissing = (p: string) => (p === "codex" ? "Codex isn't installed" : null);
    expect(chooseWorkerModel(codexComplex, { complexity: "complex" }, at({ claude: plan(0.1) }, codexMissing))).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-5",
      fellBack: true,
      why: expect.stringMatching(/Codex isn't installed/),
    });
    const stopped = () => "Claude Code's work is stopped at its usage limit";
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({ claude: plan(0.1) }, stopped))).toMatchObject({
      ok: false,
      why: expect.stringMatching(/stopped at its usage limit/),
    });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.1) }, stopped))).toMatchObject({ ok: false });
  });
});

describe("checkWorkerModels", () => {
  it("accepts good rules and refuses ones that contradict themselves", () => {
    expect(checkWorkerModels(rules)).toEqual(rules);
    expect(() => checkWorkerModels({ ...rules, minEffort: "high", maxEffort: "low" })).toThrow(/lowest allowed effort/);
    expect(() => checkWorkerModels({ ...rules, allowedModels: ["claude-sonnet-5-5"] })).toThrow(/complex-task model, Opus 5.5, must be one of the allowed models/);
    expect(() =>
      checkWorkerModels({
        ...rules,
        simple: { model: "claude-sonnet-5-5", effort: "max" },
      }),
    ).toThrow(/simple-task effort/);
    expect(() => checkWorkerModels({ ...rules, budgetPercent: 0 })).toThrow(/budget/);
    expect(() => checkWorkerModels({ ...rules, simple: { model: "", effort: "low" } })).toThrow(/Choose a model/);
  });

  it("puts the defaults back for stored rules that don't fit, when loading", () => {
    expect(checkWorkerModels(undefined, false)).toEqual(DEFAULT_WORKER_MODELS);
    // Rules that were on stay on, with the defaults: a cost limit never turns itself off.
    expect(checkWorkerModels({ ...rules, budgetPercent: "x" }, false)).toEqual({ ...DEFAULT_WORKER_MODELS, enabled: true });
    expect(checkWorkerModels({ ...rules, enabled: false, budgetPercent: "x" }, false)).toEqual(DEFAULT_WORKER_MODELS);
    expect(checkWorkerModels(DEFAULT_WORKER_MODELS)).toEqual(DEFAULT_WORKER_MODELS);
  });
});
