import { describe, expect, it } from "vitest";
import { PROVIDERS } from "./providers";
import type { PlanUsage, ProviderUsage } from "./types";
import { checkWorkerModels, chooseWorkerModel, DEFAULT_WORKER_MODELS, turnedOn, windowCountsFor, withAllowedModel, withChoice, withEffortRange, type WorkerConditions, type WorkerModels } from "./workerModels";

const now = 1_000_000;
const rules: WorkerModels = {
  ...DEFAULT_WORKER_MODELS,
  enabled: true,
  simple: { model: "claude-sonnet-5-6", effort: "medium" },
  complex: { model: "claude-opus-5-6", effort: "high" },
  allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6-luna"],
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
      model: "claude-sonnet-5-6",
      effort: "medium",
      fellBack: false,
    });
    const complex = chooseWorkerModel(rules, { complexity: "complex" }, c);
    expect(complex).toMatchObject({
      ok: true,
      model: "claude-opus-5-6",
      effort: "high",
      provider: "claude",
      fellBack: false,
    });
    expect(complex.why).toBe("Opus 5.6 at high effort for a complex task (Claude Code's 5-hour limit is at 50%, under the 70% worker budget).");
  });

  it("honours overrides within the rules and refuses those outside them", () => {
    const c = at({ claude: plan(0.1) });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-opus-5-6", effort: "low" }, c)).toMatchObject({
      ok: true,
      model: "claude-opus-5-6",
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
    expect(chooseWorkerModel({ ...rules, allowedModels: [] }, { complexity: "simple", model: "  " }, c)).toMatchObject({ ok: true, model: "claude-sonnet-5-6", why: expect.stringMatching(/for a simple task/) });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: " claude-opus-5-6 " }, c)).toMatchObject({ ok: true, model: "claude-opus-5-6" });
    // Any model is allowed with an empty list.
    expect(chooseWorkerModel({ ...rules, allowedModels: [] }, { complexity: "simple", model: "claude-fable-5-2" }, c)).toMatchObject({ ok: true, model: "claude-fable-5-2" });
  });

  it("falls back to the simple choice at the budget, or when usage is unknown, and pauses when that's spent too", () => {
    const over = chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.7) }));
    expect(over).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-6",
      effort: "medium",
      fellBack: true,
      why: expect.stringMatching(/the fallback, in place of Opus 5.6 at high effort: Claude Code's 5-hour limit is at 70%, at or past the 70% worker budget/),
    });
    // An override is no way around the budget.
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-opus-5-6" }, at({ claude: plan(0.9) }))).toMatchObject({ ok: true, model: "claude-sonnet-5-6", fellBack: true });
    // Unknown usage: the simple choice only, which is fine on its own.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({}))).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-6",
      fellBack: true,
      why: expect.stringMatching(/hasn't reported plan usage/),
    });
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({}))).toMatchObject({ ok: true, model: "claude-sonnet-5-6", fellBack: false });
    // Past the budget, the simple choice still runs, saying where usage stands.
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({ claude: plan(0.95) }))).toMatchObject({
      ok: true,
      model: "claude-sonnet-5-6",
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
      why: expect.stringMatching(/the fallback, Sonnet 5.6 at medium effort, can't run either/),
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
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.95, now - 1) }))).toMatchObject({ ok: true, model: "claude-opus-5-6" });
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
      model: "claude-sonnet-5-6",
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

describe("limits that apply to a model", () => {
  const windows = (...w: [string, number, ("allowed" | "rejected")?][]): PlanUsage => ({
    windows: w.map(([id, utilization, status = "allowed"]) => ({ id, utilization, resetsAt: now + 1000, status })),
    at: now,
  });

  it("counts a model's own limit only for that model", () => {
    expect(["five_hour", "seven_day"].every((id) => windowCountsFor(id, "claude-opus-5-6"))).toBe(true);
    // Claude Code's Fable limit counts only for Fable.
    expect(windowCountsFor("seven_day_overage_included", "claude-fable-5-2")).toBe(true);
    expect(windowCountsFor("seven_day_overage_included", "claude-opus-5-6")).toBe(false);
    // Usage credits are spent once the plan is, and Codex's extra buckets don't name their models.
    expect(["overage", "seven_day:spark"].some((id) => windowCountsFor(id, "claude-opus-5-6") || windowCountsFor(id, "gpt-6.3-astra"))).toBe(false);
    expect(windowCountsFor("seven_day_opus", "claude-opus-5-6")).toBe(true);
    expect(windowCountsFor("seven_day_opus", "claude-sonnet-5-6")).toBe(false);
    expect(windowCountsFor("seven_day_sonnet", "claude-opus-5-6")).toBe(false);
  });

  it("neither refuses nor downgrades a worker for another model's limit", () => {
    // Weekly Sonnet used up: Opus still runs, and the Sonnet simple choice doesn't.
    const sonnetOut = at({ claude: windows(["five_hour", 0.2], ["seven_day_sonnet", 1, "rejected"]) });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, sonnetOut)).toMatchObject({ ok: true, model: "claude-opus-5-6", fellBack: false });
    expect(chooseWorkerModel(rules, { complexity: "simple" }, sonnetOut)).toMatchObject({ ok: false, why: expect.stringMatching(/weekly sonnet limit is at 100%, used up/) });
    // Weekly Sonnet past the budget doesn't push Opus onto Sonnet.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: windows(["five_hour", 0.2], ["seven_day_sonnet", 0.8]) }))).toMatchObject({
      ok: true,
      model: "claude-opus-5-6",
      why: expect.stringMatching(/5-hour limit is at 20%, under/),
    });
    // Extra usage used up or refused doesn't stop work the plan still covers.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: windows(["five_hour", 0.2], ["overage", 1, "rejected"]) }))).toMatchObject({ ok: true, model: "claude-opus-5-6" });
    // The Fable limit used up refuses a Fable override, and leaves Opus alone.
    const fableOut = at({ claude: windows(["five_hour", 0.2], ["seven_day_overage_included", 1, "rejected"]) });
    expect(chooseWorkerModel({ ...rules, allowedModels: [] }, { complexity: "complex", model: "claude-fable-5-2" }, fableOut)).toMatchObject({ ok: true, model: "claude-sonnet-5-6", fellBack: true });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, fableOut)).toMatchObject({ ok: true, model: "claude-opus-5-6", fellBack: false });
    // Weekly Opus past the budget or used up sends Opus work to Sonnet.
    for (const opus of [0.8, 1]) {
      expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: windows(["five_hour", 0.2], ["seven_day_opus", opus]) }))).toMatchObject({
        ok: true,
        model: "claude-sonnet-5-6",
        fellBack: true,
        why: expect.stringMatching(/weekly opus limit/),
      });
    }
  });
});

describe("editing the rules in Settings", () => {
  it("turns on with choices of a provider that's on", () => {
    expect(turnedOn(DEFAULT_WORKER_MODELS, ["claude"])).toEqual({ ...DEFAULT_WORKER_MODELS, enabled: true });
    const codex = turnedOn(DEFAULT_WORKER_MODELS, ["codex"]);
    expect(codex).toMatchObject({ enabled: true, simple: { model: PROVIDERS.codex.utilityModel }, complex: { model: PROVIDERS.codex.defaultModel } });
    expect(checkWorkerModels(codex)).toEqual(codex);
    expect(turnedOn({ ...rules, allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6"] }, ["codex"]).allowedModels).toEqual(["claude-sonnet-5-6", "claude-opus-5-6", PROVIDERS.codex.utilityModel, PROVIDERS.codex.defaultModel]);
  });

  it("keeps the choices within the allowed models and efforts", () => {
    // A new choice is allowed, and widens the efforts.
    const opus = withChoice(rules, "simple", { model: "claude-fable-5-2", effort: "max" });
    expect(opus).toMatchObject({ allowedModels: [...rules.allowedModels, "claude-fable-5-2"], maxEffort: "max" });
    expect(checkWorkerModels(opus)).toEqual(opus);
    // With any model allowed, a choice keeps it so.
    expect(withChoice({ ...rules, allowedModels: [] }, "simple", { model: "claude-fable-5-2", effort: "low" }).allowedModels).toEqual([]);
    // Narrowing the efforts moves the choices into them, and keeps the ends in order.
    const narrowed = withEffortRange(rules, "maxEffort", "medium");
    expect(narrowed).toMatchObject({ maxEffort: "medium", complex: { effort: "medium" }, simple: { effort: "medium" } });
    expect(withEffortRange(rules, "minEffort", "xhigh")).toMatchObject({ minEffort: "xhigh", maxEffort: "xhigh", simple: { effort: "xhigh" } });
    expect(checkWorkerModels(narrowed)).toEqual(narrowed);
    // The first allowed model brings the choices' models with it; they can't be unticked.
    const any = { ...rules, allowedModels: [] };
    const first = withAllowedModel(any, "gpt-6-luna", true);
    expect(first.allowedModels).toEqual(["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6-luna"]);
    expect(checkWorkerModels(first)).toEqual(first);
    expect(withAllowedModel(first, "claude-opus-5-6", false).allowedModels).toEqual(first.allowedModels);
    expect(withAllowedModel(first, "gpt-6-luna", false).allowedModels).toEqual(["claude-sonnet-5-6", "claude-opus-5-6"]);
  });
});

describe("checkWorkerModels", () => {
  it("accepts good rules and refuses ones that contradict themselves", () => {
    expect(checkWorkerModels(rules)).toEqual(rules);
    expect(() => checkWorkerModels({ ...rules, minEffort: "high", maxEffort: "low" })).toThrow(/lowest allowed effort/);
    expect(() => checkWorkerModels({ ...rules, allowedModels: ["claude-sonnet-5-6"] })).toThrow(/complex-task model, Opus 5.6, must be one of the allowed models/);
    expect(() =>
      checkWorkerModels({
        ...rules,
        simple: { model: "claude-sonnet-5-6", effort: "max" },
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
