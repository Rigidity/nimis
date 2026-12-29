import { describe, expect, it } from "vitest";
import { PROVIDERS } from "./providers";
import type { PlanUsage, ProviderUsage } from "./types";
import {
  checkWorkerModels,
  chooseWorkerModel,
  DEFAULT_WORKER_MODELS,
  nextChoice,
  providerUnavailable,
  turnedOn,
  weighChoice,
  windowCountsFor,
  withAllowedModel,
  withChoice,
  withChoiceMoved,
  withEffortRange,
  withoutChoice,
  WORKER_USAGE_STALE_MS,
  type WorkerConditions,
  type WorkerModels,
} from "./workerModels";

const now = 1_000_000_000;
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const opus = { model: "claude-opus-5-6", effort: "high" as const };
const sonnet = { model: "claude-sonnet-5-6", effort: "medium" as const };
const astra = { model: "gpt-6.3-astra", effort: "high" as const };
const luna = { model: "gpt-6-luna", effort: "medium" as const };
const rules: WorkerModels = {
  ...DEFAULT_WORKER_MODELS,
  enabled: true,
  simple: [luna, sonnet],
  complex: [opus, astra],
  allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6.3-astra", "gpt-6-luna"],
  minEffort: "low",
  maxEffort: "high",
};
/** A plan with a weekly limit `weekly` used when `elapsed` of the week has gone, and a 5-hour one. */
const plan = (weekly: number, elapsed = 0.5, { fiveHour = 0.1, at = now, id = "seven_day" }: { fiveHour?: number; at?: number; id?: string } = {}): PlanUsage => ({
  windows: [
    { id: "five_hour", utilization: fiveHour, resetsAt: now + HOUR, status: "allowed" },
    { id, utilization: weekly, resetsAt: now + (1 - elapsed) * WEEK, status: "allowed" },
  ],
  at,
});
const at = (usage: ProviderUsage, unavailable: WorkerConditions["unavailable"] = () => null, stopPercent: number | null = null): WorkerConditions => ({ usage, unavailable, now, stopPercent });

describe("chooseWorkerModel", () => {
  it("gives a task its first choice while that provider is on pace, saying why", () => {
    const c = at({ claude: plan(0.3), codex: plan(0.3) });
    const complex = chooseWorkerModel(rules, { complexity: "complex" }, c);
    expect(complex).toMatchObject({ ok: true, model: "claude-opus-5-6", effort: "high", provider: "claude", rank: 1 });
    expect(complex.why).toBe("Opus 5.6 at high effort as complex-task choice 1 (Claude Code's weekly limit is at 30% with 50% of the week gone).");
    expect(chooseWorkerModel(rules, { complexity: "simple" }, c)).toMatchObject({ ok: true, model: "gpt-6-luna", provider: "codex", rank: 1 });
  });

  it("moves to the next provider once weekly use runs ahead of the week, keeping the task complex", () => {
    // 62% used with half the week gone is past the 5-point slack; Codex is behind.
    const c = at({ claude: plan(0.62), codex: plan(0.2) });
    const d = chooseWorkerModel(rules, { complexity: "complex" }, c);
    expect(d).toMatchObject({ ok: true, model: "gpt-6.3-astra", effort: "high", provider: "codex", rank: 2 });
    expect(d.why).toMatch(/^GPT-6.3-Astra at high effort as complex-task choice 2 \(Codex's weekly limit is at 20% with 50% of the week gone\); passed over: Opus 5.6 at high effort \(Claude Code's weekly limit is at 62% with 50% of the week gone, over pace\)\.$/);
    // Within the slack is still on pace.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.54), codex: plan(0.2) }))).toMatchObject({ model: "claude-opus-5-6" });
    // Early in the week the slack keeps the first turns from reading as over pace.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.04, 0.001), codex: plan(0) }))).toMatchObject({ model: "claude-opus-5-6" });
  });

  it("has no cap but the usage stop: with it off, only pace passes a choice over", () => {
    // Late in the week 91% is on pace, so the first choice runs.
    const late = at({ claude: plan(0.91, 0.97), codex: plan(0.5, 0.97) });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, late)).toMatchObject({ model: "claude-opus-5-6", why: expect.stringMatching(/at 91% with 97% of the week gone\)\.$/) });
    // The 5-hour limit has no pace: with the usage stop off, nearly full, it's named as the tightest, and still has room until it's used up.
    const burst = at({ claude: plan(0.1, 0.5, { fiveHour: 0.95 }), codex: plan(0.1) });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, burst)).toMatchObject({ model: "claude-opus-5-6", why: expect.stringMatching(/\(Claude Code's 5-hour limit is at 95%\)\.$/) });
    // Far ahead early in the week is over pace, which an override runs over as asked.
    const early = at({ claude: plan(0.95, 0.1), codex: plan(0.05, 0.1) });
    expect(weighChoice(opus, early)).toMatchObject({ kind: "over", why: expect.stringMatching(/at 95% with 10% of the week gone, over pace/) });
    expect(chooseWorkerModel(rules, { complexity: "complex", model: "claude-opus-5-6" }, early)).toMatchObject({ model: "claude-opus-5-6", rank: null });
    // A provider stopped at the usage stop can't run, even when asked for.
    const stopped = at({ claude: plan(0.3), codex: plan(0.1) }, (p) => (p === "claude" ? "Claude Code's work is stopped at its usage limit" : null));
    expect(chooseWorkerModel(rules, { complexity: "complex", model: "claude-opus-5-6" }, stopped)).toMatchObject({
      model: "gpt-6.3-astra",
      rank: 2,
      why: expect.stringMatching(/passed over: Opus 5.6 at high effort \(Claude Code's work is stopped at its usage limit\)/),
    });
  });

  it("passes over a choice once any limit for its model reaches the usage stop, the 5-hour one too", () => {
    const codexOn = () => null;
    // The stop watches weekly limits; for workers its percentage holds every limit, so a nearly full 5-hour limit moves the work.
    const burst = at({ claude: plan(0.1, 0.5, { fiveHour: 0.95 }), codex: plan(0.1) }, codexOn, 90);
    expect(weighChoice(opus, burst)).toMatchObject({ kind: "over", atStop: true, why: "Claude Code's 5-hour limit is at 95%, at or past the 90% usage stop" });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, burst)).toMatchObject({ model: "gpt-6.3-astra", rank: 2 });
    // Under it, the room names whichever limit is nearest the stop or pace.
    expect(weighChoice(opus, at({ claude: plan(0.1, 0.5, { fiveHour: 0.85 }) }, codexOn, 90))).toEqual({ kind: "room", why: "Claude Code's 5-hour limit is at 85%" });
    // An override gives way at the stop, though it runs over pace.
    expect(chooseWorkerModel(rules, { complexity: "complex", model: "claude-opus-5-6" }, burst)).toMatchObject({ model: "gpt-6.3-astra", why: expect.stringMatching(/passed over: Opus 5.6 at high effort \(.*90% usage stop\)/) });
    // Started despite the stop, the stopped provider isn't unavailable, but its weekly limit is still at the stop: a choice with room goes first.
    const despite = at({ claude: plan(0.92, 0.97), codex: plan(0.1, 0.97) }, codexOn, 90);
    expect(chooseWorkerModel(rules, { complexity: "complex" }, despite)).toMatchObject({ model: "gpt-6.3-astra", why: expect.stringMatching(/weekly limit is at 92% with 97% of the week gone, at or past the 90% usage stop/) });
    // With every choice over, one under the stop runs before one at it, even with less headroom by pace.
    const both = at({ claude: plan(0.85, 0.5), codex: plan(0.1, 0.5, { fiveHour: 0.92 }) }, codexOn, 90);
    expect(chooseWorkerModel(rules, { complexity: "complex" }, both)).toMatchObject({ model: "claude-opus-5-6", why: expect.stringMatching(/no choice has room, so the closest runs \(under the usage stop first, then the most headroom\)/) });
  });

  it("paces a week the provider reset early from that reset", () => {
    // 90% of the week has gone, but only half the time from the early reset to the next.
    const left = 0.1 * WEEK;
    const early = (used: number): PlanUsage => ({ windows: [{ id: "seven_day", utilization: used, resetsAt: now + left, startedAt: now - left, status: "allowed" }], at: now });
    expect(weighChoice(opus, at({ claude: early(0.4) }))).toMatchObject({ kind: "room", why: "Claude Code's weekly limit is at 40% with 50% of the time from its early reset to the next gone" });
    expect(weighChoice(opus, at({ claude: early(0.6) }))).toMatchObject({ kind: "over", atStop: false });
    // The usage stop is as strict as ever.
    expect(weighChoice(opus, { ...at({ claude: early(0.9) }), stopPercent: 90 })).toMatchObject({ kind: "over", atStop: true });
    expect(weighChoice(opus, { ...at({ claude: early(0.5) }), stopPercent: 90 })).toMatchObject({ kind: "room" });
  });

  it("finds a limit over pace wherever it is in the report", () => {
    // The general weekly limit ahead of the week, reported before a model's own limit that isn't.
    const usage: PlanUsage = {
      windows: [
        { id: "five_hour", utilization: 0.1, resetsAt: now + HOUR, status: "allowed" },
        { id: "seven_day", utilization: 0.8, resetsAt: now + WEEK / 2, status: "allowed" },
        { id: "seven_day_opus", utilization: 0.2, resetsAt: now + WEEK / 2, status: "allowed" },
      ],
      at: now,
    };
    expect(weighChoice(opus, at({ claude: usage }))).toMatchObject({ kind: "over", why: expect.stringMatching(/^Claude Code's weekly limit is at 80%/) });
    // A reset time more than a week away reads as the week just begun.
    expect(weighChoice(opus, at({ claude: plan(0.04, -0.5) }))).toMatchObject({ kind: "room", why: expect.stringMatching(/with 0% of the week gone/) });
  });

  it("treats the exact pace as over, and a weekly limit with no reset time as having no pace", () => {
    expect(weighChoice(opus, at({ claude: plan(0.55, 0.5) }))).toMatchObject({ kind: "over" });
    expect(weighChoice(opus, at({ claude: plan(0.549, 0.5) }))).toMatchObject({ kind: "room" });
    // Nearly through the week, nearly full is on pace.
    expect(weighChoice(opus, at({ claude: plan(0.9, 0.99) }))).toMatchObject({ kind: "room" });
    const noReset = (u: number): PlanUsage => ({ windows: [{ id: "seven_day", utilization: u, resetsAt: null, status: "allowed" }], at: now });
    expect(weighChoice(opus, at({ claude: noReset(0.95) }))).toEqual({ kind: "room", why: "Claude Code's weekly limit is at 95%" });
  });

  it("picks the choice with the most headroom when every one is over, rather than refusing", () => {
    // Claude 10 points ahead of pace, Codex 20: Claude has more headroom.
    const both = at({ claude: plan(0.65), codex: plan(0.75) });
    const d = chooseWorkerModel(rules, { complexity: "complex" }, both);
    expect(d).toMatchObject({ ok: true, model: "claude-opus-5-6", rank: 1, why: expect.stringMatching(/no choice has room, so the closest runs \(under the usage stop first, then the most headroom\); the others: GPT-6.3-Astra/) });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.8), codex: plan(0.6) }))).toMatchObject({ model: "gpt-6.3-astra", rank: 2 });
    // Ties go to the earlier choice.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.7), codex: plan(0.7) }))).toMatchObject({ model: "claude-opus-5-6" });
    // An override over pace runs as asked, even with less headroom than another choice.
    expect(chooseWorkerModel(rules, { complexity: "complex", model: "claude-opus-5-6" }, at({ claude: plan(0.9), codex: plan(0.7) }))).toMatchObject({ model: "claude-opus-5-6", rank: null, why: expect.stringMatching(/as asked \(.*over pace\)\.$/) });
    // A single choice over pace still runs, saying why.
    expect(chooseWorkerModel({ ...rules, complex: [opus] }, { complexity: "complex" }, at({ claude: plan(0.8) })).why).toMatch(/over pace\); no choice has room, so the closest runs \(under the usage stop first, then the most headroom\)\.$/);
    // A choice that can't run isn't called over.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.8) }, (p) => (p === "codex" ? "Codex is turned off" : null))).why).toMatch(/the others: GPT-6.3-Astra at high effort \(Codex is turned off\)\.$/);
  });

  it("keeps the order for usage that isn't reported or is stale, but never lets stale usage hide that a provider is over", () => {
    // Nothing reported: the first choice.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({}))).toMatchObject({ model: "claude-opus-5-6", why: expect.stringMatching(/hasn't reported plan usage/), weighed: [{ state: { kind: "unknown" } }, { state: { kind: "unknown" } }] });
    // Claude unreported, Codex over pace: Claude, unknown, goes first.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ codex: plan(0.9, 0.5, { fiveHour: 0.1 }) }))).toMatchObject({ model: "claude-opus-5-6" });
    // A stale report with room is unknown, so the order decides.
    const stale = plan(0.1, 0.5, { at: now - WORKER_USAGE_STALE_MS - HOUR });
    expect(weighChoice(opus, at({ claude: stale }))).toEqual({ kind: "unknown", why: "Claude Code last reported usage 4 hours ago" });
    // Exactly 3 hours old still counts.
    expect(weighChoice(opus, at({ claude: plan(0.1, 0.5, { at: now - WORKER_USAGE_STALE_MS }) }))).toMatchObject({ kind: "room" });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: stale, codex: plan(0.1) }))).toMatchObject({ model: "claude-opus-5-6" });
    // A stale report over pace still counts against the provider: usage only grows until a reset.
    const staleOver = plan(0.8, 0.5, { at: now - WORKER_USAGE_STALE_MS - HOUR });
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: staleOver, codex: plan(0.1) }))).toMatchObject({ model: "gpt-6.3-astra" });
    const staleUsedUp: PlanUsage = { ...plan(0.3), windows: [{ id: "seven_day", utilization: 0.3, resetsAt: now + WEEK / 2, status: "rejected" }], at: now - WORKER_USAGE_STALE_MS - HOUR };
    expect(weighChoice(opus, at({ claude: staleUsedUp }))).toMatchObject({ kind: "blocked" });
    // A window that has reset since the report is empty again.
    const reset: PlanUsage = { windows: [{ id: "seven_day", utilization: 0.99, resetsAt: now - 1, status: "allowed" }], at: now - 2 * HOUR };
    // Its share of the week is unknown until the next report, so it has no pace.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: reset }))).toMatchObject({ model: "claude-opus-5-6", why: expect.stringMatching(/\(Claude Code's weekly limit is at 0%\)\.$/) });
  });

  it("never runs a choice that can't, and starts nothing when none can", () => {
    const codexOff = (p: string) => (p === "codex" ? "Codex is turned off" : null);
    expect(chooseWorkerModel(rules, { complexity: "simple" }, at({ claude: plan(0.1) }, codexOff))).toMatchObject({ model: "claude-sonnet-5-6", rank: 2, why: expect.stringMatching(/passed over: GPT-6-Luna at medium effort \(Codex is turned off\)/) });
    // An unavailable or used-up choice isn't picked even when the others are over.
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(0.8), codex: plan(0.2) }, codexOff))).toMatchObject({ model: "claude-opus-5-6" });
    const usedUp: PlanUsage = { windows: [{ id: "seven_day", utilization: 0.4, resetsAt: now + WEEK / 2, status: "rejected" }], at: now };
    expect(chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: usedUp, codex: plan(0.8) }))).toMatchObject({ model: "gpt-6.3-astra" });
    const none = chooseWorkerModel(rules, { complexity: "complex" }, at({ claude: plan(1), codex: plan(0.2) }, codexOff));
    expect(none).toMatchObject({ ok: false, why: expect.stringMatching(/^No worker can start: Opus 5.6 at high effort: Claude Code's weekly limit is used up; GPT-6.3-Astra at high effort: Codex is turned off\./) });
    // A complex task never gets a simple choice, however much room it has.
    expect(chooseWorkerModel({ ...rules, complex: [opus] }, { complexity: "complex" }, at({ claude: plan(1), codex: plan(0) }))).toMatchObject({ ok: false });
    const stopped = () => "Claude Code's work is stopped at its usage limit";
    expect(chooseWorkerModel({ ...rules, simple: [sonnet] }, { complexity: "simple" }, at({ claude: plan(0.1) }, stopped))).toMatchObject({ ok: false, why: expect.stringMatching(/stopped at its usage limit/) });
  });

  it("honours overrides within the rules and refuses those outside them", () => {
    const c = at({ claude: plan(0.1), codex: plan(0.1) });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-opus-5-6", effort: "low" }, c)).toMatchObject({ ok: true, model: "claude-opus-5-6", effort: "low", rank: null, why: expect.stringMatching(/^Opus 5.6 at low effort as asked/) });
    // A model override takes its effort from the task's choice of it, else the first choice's.
    expect(chooseWorkerModel(rules, { complexity: "complex", model: "gpt-6.3-astra" }, c)).toMatchObject({ model: "gpt-6.3-astra", effort: "high", rank: null });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-opus-5-6" }, c)).toMatchObject({ model: "claude-opus-5-6", effort: "medium" });
    // An effort alone changes every choice's effort, and still routes.
    expect(chooseWorkerModel(rules, { complexity: "complex", effort: "low" }, at({ claude: plan(0.8), codex: plan(0.1) }))).toMatchObject({ model: "gpt-6.3-astra", effort: "low", rank: 2, why: expect.stringMatching(/complex-task choice 2, as asked/) });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "claude-fable-5-2" }, c)).toMatchObject({ ok: false, why: expect.stringMatching(/Fable 5.2 isn't one of the models workers may use/) });
    expect(chooseWorkerModel(rules, { complexity: "complex", effort: "max" }, c)).toMatchObject({ ok: false, why: expect.stringMatching(/from low to high effort, not max/) });
    // An empty override is none; spaces around one are dropped.
    expect(chooseWorkerModel(rules, { complexity: "simple", model: "  " }, c)).toMatchObject({ ok: true, model: "gpt-6-luna", why: expect.stringMatching(/simple-task choice 1/) });
    expect(chooseWorkerModel(rules, { complexity: "simple", model: " claude-opus-5-6 " }, c)).toMatchObject({ ok: true, model: "claude-opus-5-6" });
    // Any model is allowed with an empty list.
    expect(chooseWorkerModel({ ...rules, allowedModels: [] }, { complexity: "simple", model: "claude-fable-5-2" }, c)).toMatchObject({ ok: true, model: "claude-fable-5-2" });
  });

  it("runs an override over pace as asked, but not where it can't run", () => {
    const overPace = at({ claude: plan(0.7), codex: plan(0.1) });
    expect(chooseWorkerModel(rules, { complexity: "complex", model: "claude-opus-5-6", from: "as the Opus role sets" }, overPace)).toMatchObject({ model: "claude-opus-5-6", why: expect.stringMatching(/as the Opus role sets \(.*over pace\)/) });
    const codexMissing = (p: string) => (p === "codex" ? "Codex isn't installed" : null);
    expect(chooseWorkerModel(rules, { complexity: "complex", model: "gpt-6.3-astra" }, at({ claude: plan(0.1) }, codexMissing))).toMatchObject({ model: "claude-opus-5-6", why: expect.stringMatching(/Codex isn't installed/) });
  });

  it("puts a named provider's choices first", () => {
    const c = at({ claude: plan(0.1), codex: plan(0.1) });
    expect(chooseWorkerModel(rules, { complexity: "complex", provider: "codex" }, c)).toMatchObject({ model: "gpt-6.3-astra", rank: null, why: expect.stringMatching(/as asked/) });
    // Over pace as asked; where it can't run, the other choices.
    expect(chooseWorkerModel(rules, { complexity: "complex", provider: "codex" }, at({ claude: plan(0.1), codex: plan(0.7) }))).toMatchObject({ model: "gpt-6.3-astra" });
    // Among the provider's choices, one with room before one over pace.
    const claudeTwo = { ...rules, complex: [opus, sonnet] };
    const opusAhead: PlanUsage = { windows: [{ id: "seven_day", utilization: 0.2, resetsAt: now + WEEK / 2, status: "allowed" }, { id: "seven_day_opus", utilization: 0.8, resetsAt: now + WEEK / 2, status: "allowed" }], at: now };
    expect(chooseWorkerModel(claudeTwo, { complexity: "complex", provider: "claude" }, at({ claude: opusAhead }))).toMatchObject({ model: "claude-sonnet-5-6", rank: null });
    expect(chooseWorkerModel(rules, { complexity: "complex", provider: "codex" }, at({ claude: plan(0.1) }, (p) => (p === "codex" ? "Codex is turned off" : null)))).toMatchObject({ model: "claude-opus-5-6" });
    expect(chooseWorkerModel({ ...rules, complex: [opus] }, { complexity: "complex", provider: "codex" }, c)).toMatchObject({ ok: false, why: expect.stringMatching(/no Codex model; to run on Codex, pass one of its models/) });
    expect(chooseWorkerModel(rules, { complexity: "complex", provider: "codex", model: "claude-opus-5-6" }, c)).toMatchObject({ ok: false, fixable: true, why: expect.stringMatching(/is a Claude Code model/) });
  });
});

describe("limits that apply to a model", () => {
  const windows = (...w: [string, number, ("allowed" | "rejected")?][]): PlanUsage => ({
    windows: w.map(([id, utilization, status = "allowed"]) => ({ id, utilization, resetsAt: now + WEEK / 2, status })),
    at: now,
  });
  const claudeOnly: WorkerModels = { ...rules, simple: [sonnet], complex: [opus, sonnet] };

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

  it("weighs each choice by its own model's limits", () => {
    // Weekly Sonnet used up: Opus still runs, and Sonnet doesn't.
    const sonnetOut = at({ claude: windows(["five_hour", 0.2], ["seven_day_sonnet", 1, "rejected"]) });
    expect(chooseWorkerModel(claudeOnly, { complexity: "complex" }, sonnetOut)).toMatchObject({ ok: true, model: "claude-opus-5-6" });
    expect(chooseWorkerModel(claudeOnly, { complexity: "simple" }, sonnetOut)).toMatchObject({ ok: false, why: expect.stringMatching(/weekly sonnet limit is used up/) });
    // Extra usage used up doesn't stop work the plan still covers.
    expect(chooseWorkerModel(claudeOnly, { complexity: "complex" }, at({ claude: windows(["five_hour", 0.2], ["overage", 1, "rejected"]) }))).toMatchObject({ ok: true, model: "claude-opus-5-6" });
    // The Fable limit used up turns a Fable override over to the task's choices, and leaves Opus alone.
    const fableOut = at({ claude: windows(["five_hour", 0.2], ["seven_day_overage_included", 1, "rejected"]) });
    expect(chooseWorkerModel({ ...claudeOnly, allowedModels: [] }, { complexity: "complex", model: "claude-fable-5-2" }, fableOut)).toMatchObject({ ok: true, model: "claude-opus-5-6", why: expect.stringMatching(/passed over: Fable 5.2 at high effort \(Claude Code.s weekly with extra usage limit is used up\)/) });
    expect(chooseWorkerModel(claudeOnly, { complexity: "complex" }, fableOut)).toMatchObject({ model: "claude-opus-5-6", rank: 1 });
    // Weekly Opus used up sends Opus work to the next choice.
    expect(chooseWorkerModel(claudeOnly, { complexity: "complex" }, at({ claude: windows(["five_hour", 0.2], ["seven_day_opus", 1, "rejected"]) }))).toMatchObject({ model: "claude-sonnet-5-6", rank: 2 });
    // A report with no limit for the model leaves it unknown.
    expect(weighChoice(opus, at({ claude: windows(["overage", 0.2]) }))).toEqual({ kind: "unknown", why: "Claude Code hasn't reported a limit that counts for Opus 5.6" });
    // Weekly Opus over pace sends Opus work to the next choice, Sonnet, whose limits have room.
    expect(chooseWorkerModel(claudeOnly, { complexity: "complex" }, at({ claude: windows(["five_hour", 0.2], ["seven_day", 0.3], ["seven_day_opus", 0.8]) }))).toMatchObject({
      model: "claude-sonnet-5-6",
      why: expect.stringMatching(/weekly opus limit is at 80% .*over pace/),
    });
  });
});

describe("editing the rules in Settings", () => {
  it("turns on with choices of a provider that's on", () => {
    expect(turnedOn(DEFAULT_WORKER_MODELS, ["claude"])).toEqual({ ...DEFAULT_WORKER_MODELS, enabled: true });
    const codex = turnedOn(DEFAULT_WORKER_MODELS, ["codex"]);
    expect(codex).toMatchObject({ enabled: true, simple: [{ model: PROVIDERS.codex.utilityModel }], complex: [{ model: PROVIDERS.codex.defaultModel }] });
    expect(checkWorkerModels(codex)).toEqual(codex);
    // A restricted list gains the models the choices moved to, so the rules stay valid.
    const allowed = turnedOn({ ...rules, simple: [sonnet], complex: [opus], allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6"] }, ["codex"]);
    expect(allowed.allowedModels).toEqual(["claude-sonnet-5-6", "claude-opus-5-6", PROVIDERS.codex.utilityModel, PROVIDERS.codex.defaultModel]);
    expect(checkWorkerModels(allowed)).toEqual(allowed);
    // Choices that land on the same model and effort merge.
    expect(turnedOn({ ...rules, complex: [astra, { ...opus, model: "claude-fable-5-2" }], allowedModels: [] }, ["codex"]).complex).toEqual([astra]);
  });

  it("edits, orders and removes a task's choices, keeping them within the rules", () => {
    const narrow = { ...rules, allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6.3-astra", "gpt-6-luna"] };
    // A new choice is allowed, and widens the efforts.
    const fable = withChoice(narrow, "complex", 2, { model: "claude-fable-5-2", effort: "max" });
    expect(fable).toMatchObject({ complex: [opus, astra, { model: "claude-fable-5-2", effort: "max" }], maxEffort: "max", allowedModels: [...narrow.allowedModels, "claude-fable-5-2"] });
    expect(checkWorkerModels(fable)).toEqual(fable);
    expect(withChoice(rules, "complex", 0, { ...opus, effort: "low" }).complex).toEqual([{ ...opus, effort: "low" }, astra]);
    // A choice below the lowest effort lowers it.
    const lower = withChoice({ ...rules, minEffort: "medium" }, "complex", 0, { ...opus, effort: "low" });
    expect(lower.minEffort).toBe("low");
    expect(checkWorkerModels(lower)).toEqual(lower);
    // With any model allowed, a new choice keeps it so.
    expect(withChoice({ ...rules, allowedModels: [] }, "complex", 2, { model: "claude-fable-5-2", effort: "low" }).allowedModels).toEqual([]);
    expect(withChoiceMoved(rules, "complex", 1, -1).complex).toEqual([astra, opus]);
    expect(withChoiceMoved(rules, "complex", 1, 1)).toBe(rules);
    expect(withChoiceMoved(rules, "complex", 0, -1)).toBe(rules);
    expect(withoutChoice(rules, "complex", 0).complex).toEqual([astra]);
    // A task keeps at least one choice.
    expect(withoutChoice({ ...rules, complex: [opus] }, "complex", 0).complex).toEqual([opus]);
  });

  it("suggests another provider's model to add, then another model", () => {
    expect(nextChoice({ ...rules, complex: [opus] }, "complex", ["claude", "codex"])).toEqual({ model: PROVIDERS.codex.defaultModel, effort: "high" });
    expect(nextChoice({ ...rules, simple: [sonnet] }, "simple", ["claude", "codex"])).toEqual({ model: PROVIDERS.codex.utilityModel, effort: "medium" });
    // With every provider used, another of their models, an allowed one first.
    expect(nextChoice({ ...rules, complex: [opus] }, "complex", ["claude"])).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    // With any model allowed: the usual model, then the strongest for complex tasks, the cheapest for simple ones.
    expect(nextChoice({ ...rules, complex: [sonnet], allowedModels: [] }, "complex", ["claude"])).toEqual({ model: "claude-opus-5-6", effort: "medium" });
    expect(nextChoice({ ...rules, complex: [opus], allowedModels: [] }, "complex", ["claude"])).toEqual({ model: "claude-fable-5-2", effort: "high" });
    expect(nextChoice({ ...rules, simple: [sonnet], allowedModels: [] }, "simple", ["claude"])).toEqual({ model: PROVIDERS.claude.utilityModel, effort: "medium" });
    expect(nextChoice({ ...rules, simple: [sonnet, { model: PROVIDERS.claude.utilityModel, effort: "low" }], allowedModels: [] }, "simple", ["claude"])?.model).toBe("claude-opus-5-6");
    // Only allowed models while they're restricted: never another provider's that isn't, and nothing once they're all used.
    expect(nextChoice({ ...rules, complex: [opus], allowedModels: ["claude-opus-5-6", "claude-sonnet-5-6"] }, "complex", ["claude", "codex"])).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    expect(nextChoice({ ...rules, complex: [opus], allowedModels: ["claude-opus-5-6"] }, "complex", ["claude", "codex"])).toBeNull();
    // Nothing left to add.
    const every = PROVIDERS.claude.models.map((m) => ({ model: m.value, effort: "high" as const }));
    expect(nextChoice({ ...rules, complex: every, allowedModels: [] }, "complex", ["claude"])).toBeNull();
    // Picking a model and effort another choice has merges the two.
    expect(withChoice(rules, "complex", 1, opus).complex).toEqual([opus]);
  });

  it("keeps the choices within the allowed models and efforts", () => {
    // Narrowing the efforts moves every choice into them, and keeps the ends in order.
    const narrowed = withEffortRange(rules, "maxEffort", "medium");
    expect(narrowed).toMatchObject({ maxEffort: "medium", complex: [{ effort: "medium" }, { effort: "medium" }], simple: [{ effort: "medium" }, { effort: "medium" }] });
    expect(withEffortRange(rules, "minEffort", "xhigh")).toMatchObject({ minEffort: "xhigh", maxEffort: "xhigh", simple: [{ effort: "xhigh" }, { effort: "xhigh" }] });
    expect(checkWorkerModels(narrowed)).toEqual(narrowed);
    // Choices the range moves onto the same model and effort merge.
    expect(withEffortRange({ ...rules, complex: [opus, { ...opus, effort: "low" }] }, "minEffort", "high").complex).toEqual([opus]);
    // The first allowed model brings every choice's model with it; they can't be unticked.
    const any = { ...rules, simple: [sonnet], complex: [opus, astra], allowedModels: [] };
    const first = withAllowedModel(any, "gpt-6-luna", true);
    expect(first.allowedModels).toEqual(["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6.3-astra", "gpt-6-luna"]);
    expect(checkWorkerModels(first)).toEqual(first);
    expect(withAllowedModel(first, "gpt-6.3-astra", false).allowedModels).toEqual(first.allowedModels);
    expect(withAllowedModel(first, "gpt-6-luna", false).allowedModels).toEqual(["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6.3-astra"]);
  });
});

describe("checkWorkerModels", () => {
  it("accepts good rules and refuses ones that contradict themselves", () => {
    expect(checkWorkerModels(rules)).toEqual(rules);
    expect(() => checkWorkerModels({ ...rules, minEffort: "high", maxEffort: "low" })).toThrow(/lowest allowed effort/);
    expect(() => checkWorkerModels({ ...rules, allowedModels: ["claude-sonnet-5-6", "gpt-6-luna", "claude-opus-5-6"] })).toThrow(/complex-task model GPT-6.3-Astra must be one of the allowed models/);
    expect(() => checkWorkerModels({ ...rules, simple: [{ model: "claude-sonnet-5-6", effort: "max" }] })).toThrow(/simple-task effort/);
    expect(() => checkWorkerModels({ ...rules, simple: [{ model: "", effort: "low" }] })).toThrow(/Choose from 1 to 4/);
    expect(() => checkWorkerModels({ ...rules, complex: [] })).toThrow(/Choose from 1 to 4/);
    expect(() => checkWorkerModels({ ...rules, complex: [opus, astra, sonnet, luna, { ...opus, effort: "low" }] })).toThrow(/Choose from 1 to 4/);
    // Repeats merge.
    expect(checkWorkerModels({ ...rules, complex: [opus, astra, opus] }).complex).toEqual([opus, astra]);
  });

  it("carries rules from before ranked choices over as one-choice lists, dropping the old budget", () => {
    const legacy = { enabled: true, simple: sonnet, complex: opus, allowedModels: [], minEffort: "low", maxEffort: "xhigh", budgetPercent: 90 };
    const migrated = { enabled: true, simple: [sonnet], complex: [opus], allowedModels: [], minEffort: "low", maxEffort: "xhigh" };
    expect(checkWorkerModels(legacy, false)).toEqual(migrated);
    // A save from something that still sends the old shape works too.
    expect(checkWorkerModels(legacy)).toEqual(migrated);
    // The usage stop is the one cap: a budget is dropped whatever it was, as are keys the rules don't have.
    expect(checkWorkerModels({ ...legacy, budgetPercent: 70 }, false)).toEqual(migrated);
    expect(checkWorkerModels({ ...migrated, capPercent: 0, budgetPercent: "x" })).toEqual(migrated);
    // Explicit choices of models no longer listed, like the 5.5 ones, carry over as they were.
    const older = { ...legacy, simple: { model: "claude-sonnet-5-5", effort: "medium" }, complex: { model: "claude-opus-5-5", effort: "high" } };
    expect(checkWorkerModels(older, false)).toMatchObject({ simple: [{ model: "claude-sonnet-5-5", effort: "medium" }], complex: [{ model: "claude-opus-5-5", effort: "high" }] });
    // And route by their own ids.
    expect(chooseWorkerModel(checkWorkerModels(older), { complexity: "complex" }, at({ claude: plan(0.3) }))).toMatchObject({ ok: true, model: "claude-opus-5-5", rank: 1, why: expect.stringMatching(/^claude-opus-5-5 at high effort as complex-task choice 1/) });
    // One choice: below the old budget, the same choice as before.
    expect(chooseWorkerModel(checkWorkerModels(legacy), { complexity: "complex" }, at({ claude: plan(0.3) }))).toMatchObject({ ok: true, model: "claude-opus-5-6", rank: 1 });
    // Past a 70% budget the old rules gave a complex task the simple choice; now it stays complex, on pace late in the week.
    const seventy = checkWorkerModels({ ...legacy, budgetPercent: 70 });
    expect(chooseWorkerModel(seventy, { complexity: "complex" }, at({ claude: plan(0.75, 0.9) }))).toMatchObject({ ok: true, model: "claude-opus-5-6", rank: 1, why: expect.stringMatching(/at 75% with 90% of the week gone\)\.$/) });
  });

  it("puts the defaults back for stored rules that don't fit, when loading", () => {
    expect(checkWorkerModels(undefined, false)).toEqual(DEFAULT_WORKER_MODELS);
    // Rules that were on stay on, with the defaults: a cost limit never turns itself off.
    expect(checkWorkerModels({ ...rules, minEffort: "x" }, false)).toEqual({ ...DEFAULT_WORKER_MODELS, enabled: true });
    expect(checkWorkerModels({ ...rules, enabled: false, minEffort: "x" }, false)).toEqual(DEFAULT_WORKER_MODELS);
    expect(checkWorkerModels(DEFAULT_WORKER_MODELS)).toEqual(DEFAULT_WORKER_MODELS);
  });
});

it("says why a provider can't start work: it's off, not here, or has no account that can", () => {
  const why = (over: Partial<Parameters<typeof providerUnavailable>[1]>) => providerUnavailable("claude", { providers: ["claude"], halted: null, ...over });
  expect(why({})).toBeNull();
  expect(why({ providers: [], halted: { why: "Stopped.", stopped: true } })).toBe("Claude Code is turned off");
  expect(why({ installed: () => false })).toBe("Claude Code isn't installed");
  expect(why({ halted: { why: "Every account is stopped.", stopped: true } })).toBe("Claude Code's work is stopped at its usage limit");
  expect(why({ halted: { why: "Work is stopped.", stopped: true, name: "Claude Code (Work)" } })).toBe("Claude Code (Work)'s work is stopped at its usage limit");
  expect(why({ halted: { why: "Claude Code (Work) is turned off.", stopped: false } })).toBe("Claude Code (Work) is turned off");
});
