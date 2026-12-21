// How a thread that starts another (a worker, through create_thread) picks the worker's model and
// reasoning effort when the user has rules for it (Settings.workerModels): ranked choices for simple
// tasks and for complex ones, which may mix providers, the models and efforts allowed, and a cap on
// a provider's plan limits. A worker gets the first choice for its task whose provider has room, on
// pace for the week and under the cap. The backend decides by chooseWorkerModel, and Settings shows
// what it would choose now with the same function.

import { enabledModel, modelLabel, modelOptions, PROVIDERS, providerOfModel, type ProviderId } from "./providers";
import { EFFORT_LEVELS, effortLabel, type EffortLevel, formatPercent, providerLabel, type ProviderUsage, usageAt, usageWindowLabel, usageWindowParts, windowLength } from "./types";

export type TaskComplexity = "simple" | "complex";

export const TASK_COMPLEXITIES: readonly TaskComplexity[] = ["simple", "complex"];

export interface WorkerChoice {
  model: string;
  effort: EffortLevel;
}

export interface WorkerModels {
  /** Off by default: workers get what the starting thread asks for, or the user's defaults. */
  enabled: boolean;
  /** Ranked choices for simple tasks, at least one: a worker gets the first whose provider has room. */
  simple: WorkerChoice[];
  /** Ranked choices for complex tasks, the same way. A complex task never gets a simple choice. */
  complex: WorkerChoice[];
  /** The models a worker may run with, even when asked for by name; empty allows any. */
  allowedModels: string[];
  /** The efforts a worker may run at, from `minEffort` to `maxEffort`. */
  minEffort: EffortLevel;
  maxEffort: EffortLevel;
  /**
   * A choice is passed over once a limit that counts for its model is at this percentage, even on
   * pace. No worker starts on a provider whose limit is used up, or that's stopped
   * (Settings.usageStopPercent).
   */
  capPercent: number;
}

export const DEFAULT_WORKER_MODELS: WorkerModels = {
  enabled: false,
  simple: [{ model: "claude-sonnet-5-6", effort: "medium" }],
  complex: [{ model: PROVIDERS.claude.defaultModel, effort: "high" }],
  allowedModels: [],
  minEffort: "low",
  maxEffort: "xhigh",
  capPercent: 90,
};

/** The caps Settings offers. */
export const WORKER_CAP_PERCENTS = [70, 80, 90, 95];

/** The most choices a task may have. */
export const MAX_WORKER_CHOICES = 4;

/**
 * How far weekly use may run ahead of the share of the week gone before a provider is over pace, so
 * the first turns of a week don't read as over it.
 */
export const PACE_SLACK = 0.05;

/** A report older than this can't say a provider has room: usage only grows until a reset. */
export const WORKER_USAGE_STALE_MS = 3 * 3_600_000;

const effortRank = (e: EffortLevel) => EFFORT_LEVELS.findIndex((l) => l.value === e);
const isEffort = (v: unknown): v is EffortLevel => EFFORT_LEVELS.some((l) => l.value === v);

function effortAllowed(rules: Pick<WorkerModels, "minEffort" | "maxEffort">, effort: EffortLevel): boolean {
  return effortRank(effort) >= effortRank(rules.minEffort) && effortRank(effort) <= effortRank(rules.maxEffort);
}

function modelAllowed(rules: Pick<WorkerModels, "allowedModels">, model: string): boolean {
  return rules.allowedModels.length === 0 || rules.allowedModels.includes(model);
}

const sameChoice = (a: WorkerChoice, b: WorkerChoice) => a.model === b.model && a.effort === b.effort;
const dedupe = (choices: WorkerChoice[]) => choices.filter((c, i) => choices.findIndex((d) => sameChoice(c, d)) === i);

// Edits from Settings that keep the rules valid, so each one saves: every choice always stays within
// the allowed models and efforts.

const byRank = (a: EffortLevel, b: EffortLevel) => effortRank(a) - effortRank(b);
const clampEffort = (e: EffortLevel, min: EffortLevel, max: EffortLevel) => (byRank(e, min) < 0 ? min : byRank(e, max) > 0 ? max : e);

/** `rules` with a task's choices replaced, allowing their models and widening the efforts to include them. */
function withChoices(rules: WorkerModels, complexity: TaskComplexity, choices: WorkerChoice[]): WorkerModels {
  choices = dedupe(choices);
  const added = choices.map((c) => c.model).filter((m) => !rules.allowedModels.includes(m));
  const efforts = choices.map((c) => c.effort);
  return {
    ...rules,
    [complexity]: choices,
    allowedModels: rules.allowedModels.length ? [...new Set([...rules.allowedModels, ...added])] : rules.allowedModels,
    minEffort: efforts.reduce((min, e) => (byRank(e, min) < 0 ? e : min), rules.minEffort),
    maxEffort: efforts.reduce((max, e) => (byRank(e, max) > 0 ? e : max), rules.maxEffort),
  };
}

/** `rules` with a task's choice at `index` changed, or added at the end when `index` is past it. */
export function withChoice(rules: WorkerModels, complexity: TaskComplexity, index: number, choice: WorkerChoice): WorkerModels {
  const choices = [...rules[complexity]];
  choices[Math.min(index, choices.length)] = choice;
  return withChoices(rules, complexity, choices);
}

/** `rules` with a task's choice at `index` removed, keeping at least one. */
export function withoutChoice(rules: WorkerModels, complexity: TaskComplexity, index: number): WorkerModels {
  const choices = rules[complexity];
  return choices.length > 1 ? { ...rules, [complexity]: choices.filter((_, i) => i !== index) } : rules;
}

/** `rules` with a task's choice at `index` moved one place earlier (-1) or later (1). */
export function withChoiceMoved(rules: WorkerModels, complexity: TaskComplexity, index: number, by: -1 | 1): WorkerModels {
  const to = index + by;
  const choices = [...rules[complexity]];
  if (to < 0 || to >= choices.length) return rules;
  [choices[index], choices[to]] = [choices[to], choices[index]];
  return { ...rules, [complexity]: choices };
}

/**
 * A choice to add to a task's, at its last choice's effort: the usual model of an enabled provider
 * the task doesn't use yet, so a second choice moves work to another plan; else another model of an
 * enabled provider, preferring allowed ones.
 */
export function nextChoice(rules: WorkerModels, complexity: TaskComplexity, providers: readonly ProviderId[]): WorkerChoice {
  const choices = rules[complexity];
  const effort = choices[choices.length - 1].effort;
  const usedProviders = new Set(choices.map((c) => providerOfModel(c.model)));
  const fresh = providers.find((p) => !usedProviders.has(p));
  if (fresh) return { model: PROVIDERS[fresh][complexity === "simple" ? "utilityModel" : "defaultModel"], effort };
  const unused = modelOptions(null, providers).map((o) => o.value).filter((m) => !choices.some((c) => c.model === m));
  return { model: unused.find((m) => modelAllowed(rules, m)) ?? unused[0] ?? choices[0].model, effort };
}

/** `rules` with one end of the allowed efforts moved, moving the other end and the choices' efforts to fit. */
export function withEffortRange(rules: WorkerModels, end: "minEffort" | "maxEffort", effort: EffortLevel): WorkerModels {
  const minEffort = end === "minEffort" ? effort : byRank(effort, rules.minEffort) < 0 ? effort : rules.minEffort;
  const maxEffort = end === "maxEffort" ? effort : byRank(effort, rules.maxEffort) > 0 ? effort : rules.maxEffort;
  const fit = (choices: WorkerChoice[]) => dedupe(choices.map((c) => ({ ...c, effort: clampEffort(c.effort, minEffort, maxEffort) })));
  return { ...rules, minEffort, maxEffort, simple: fit(rules.simple), complex: fit(rules.complex) };
}

/** `rules` turned on, with any choice whose provider is off moved to a model of one that's on. */
export function turnedOn(rules: WorkerModels, providers: readonly ProviderId[]): WorkerModels {
  let next = { ...rules, enabled: true };
  for (const complexity of TASK_COMPLEXITIES) {
    const kind = complexity === "simple" ? "utilityModel" : "defaultModel";
    const moved = dedupe(next[complexity].map((c) => ({ ...c, model: enabledModel(c.model, providers, kind) })));
    if (moved.length !== next[complexity].length || moved.some((c, i) => !sameChoice(c, next[complexity][i]))) next = withChoices(next, complexity, moved);
  }
  return next;
}

/** The models the choices use, which stay allowed while any are listed. */
export function choiceModels(rules: WorkerModels): string[] {
  return [...new Set([...rules.simple, ...rules.complex].map((c) => c.model))];
}

/** `rules` with `model` allowed or not. Allowing the first also allows the choices' models; an empty list allows any. */
export function withAllowedModel(rules: WorkerModels, model: string, allowed: boolean): WorkerModels {
  if (!allowed) return { ...rules, allowedModels: choiceModels(rules).includes(model) ? rules.allowedModels : rules.allowedModels.filter((m) => m !== model) };
  return { ...rules, allowedModels: [...new Set([...choiceModels(rules), ...rules.allowedModels, model])] };
}

/**
 * Checks worker model rules from Settings. `strict` throws on anything wrong (a save); otherwise a
 * stored value that no longer fits gives way to the defaults (a load), staying on if it was on, so
 * a cost limit never quietly turns itself off. Rules from before ranked choices (one choice per task
 * and a `budgetPercent`) carry over as one-choice lists, the budget as the cap.
 */
export function checkWorkerModels(value: unknown, strict = true): WorkerModels {
  const fail = (message: string): WorkerModels => {
    if (strict) throw new Error(message);
    const wasOn = !!value && typeof value === "object" && (value as { enabled?: unknown }).enabled === true;
    return { ...structuredClone(DEFAULT_WORKER_MODELS), enabled: wasOn };
  };
  if (!value || typeof value !== "object") return fail("The worker model rules are missing.");
  const v = value as Record<string, unknown>;
  const choice = (c: unknown): WorkerChoice | null => {
    if (!c || typeof c !== "object") return null;
    const { model, effort } = c as Record<string, unknown>;
    return typeof model === "string" && model.trim() && isEffort(effort) ? { model: model.trim(), effort } : null;
  };
  const choices = (list: unknown): WorkerChoice[] | null => {
    const items = Array.isArray(list) ? list : list && typeof list === "object" ? [list] : [];
    const parsed = items.map(choice);
    return parsed.length && parsed.length <= MAX_WORKER_CHOICES && parsed.every((c) => c !== null) ? dedupe(parsed as WorkerChoice[]) : null;
  };
  const simple = choices(v.simple);
  const complex = choices(v.complex);
  if (typeof v.enabled !== "boolean") return fail("Turn the worker model rules on or off.");
  if (!simple || !complex) return fail(`Choose from 1 to ${MAX_WORKER_CHOICES} models and efforts for simple and for complex tasks.`);
  if (!Array.isArray(v.allowedModels) || !v.allowedModels.every((m) => typeof m === "string" && m.trim())) return fail("The allowed models must be a list of model ids.");
  if (!isEffort(v.minEffort) || !isEffort(v.maxEffort) || effortRank(v.minEffort) > effortRank(v.maxEffort)) return fail("The lowest allowed effort must be at most the highest.");
  const cap = v.capPercent ?? v.budgetPercent;
  if (!(typeof cap === "number" && Number.isInteger(cap) && cap >= 1 && cap <= 100)) return fail("The worker cap must be a whole percentage from 1 to 100.");
  const rules: WorkerModels = {
    enabled: v.enabled,
    simple,
    complex,
    allowedModels: [...new Set((v.allowedModels as string[]).map((m) => m.trim()))],
    minEffort: v.minEffort,
    maxEffort: v.maxEffort,
    capPercent: cap,
  };
  for (const complexity of TASK_COMPLEXITIES) {
    for (const c of rules[complexity]) {
      if (!modelAllowed(rules, c.model)) return fail(`The ${complexity}-task model ${modelLabel(c.model)} must be one of the allowed models.`);
      if (!effortAllowed(rules, c.effort)) return fail(`The ${complexity}-task effort ${effortLabel(c.effort)} must be within the allowed efforts.`);
    }
  }
  return rules;
}

/**
 * Why a provider can't start work now, or null if it can: turned off, not installed (checked only
 * where that's known, by the backend), or stopped at its usage limit (Settings.usageStopPercent).
 */
export function providerUnavailable(
  provider: ProviderId,
  s: { providers: readonly ProviderId[]; stopped: (provider: ProviderId) => boolean; installed?: (provider: ProviderId) => boolean },
): string | null {
  if (!s.providers.includes(provider)) return `${providerLabel(provider)} is turned off`;
  if (s.installed && !s.installed(provider)) return `${providerLabel(provider)} isn't installed`;
  return s.stopped(provider) ? `${providerLabel(provider)}'s work is stopped at its usage limit` : null;
}

/** What a worker's starter asked for. */
export interface WorkerRequest {
  complexity: TaskComplexity;
  /** Explicit overrides, honoured within the rules. */
  model?: string;
  effort?: EffortLevel;
  /** Prefer the task's choices on this provider. */
  provider?: ProviderId;
  /** Where the overrides came from, for the decision ("as asked" by default). */
  from?: string;
}

/** What the backend knows when it decides. */
export interface WorkerConditions {
  usage: ProviderUsage;
  /** Why a provider can't start work now (turned off, not installed, stopped at its usage limit), or null if it can. */
  unavailable: (provider: ProviderId) => string | null;
  now: number;
}

/**
 * Where a choice stands: "room" when its provider has room, or its usage is unknown (the order
 * decides then); "over" when a limit for its model is past the pace or the cap, with how far
 * (`headroom`, negative) and whether it's the cap; "blocked" when it can't run at all.
 */
export type ChoiceState = { kind: "room"; why: string } | { kind: "over"; why: string; headroom: number; capped: boolean } | { kind: "blocked"; why: string };

/** A choice the decision weighed, and where it stood. */
export interface WeighedChoice extends WorkerChoice {
  provider: ProviderId;
  state: ChoiceState;
}

export type WorkerDecision =
  | {
      ok: true;
      model: string;
      effort: EffortLevel;
      provider: ProviderId;
      /** Its place in the task's choices, from 1; null for an override that isn't one. */
      rank: number | null;
      why: string;
      /** Every choice weighed, in the order they were. */
      weighed: WeighedChoice[];
    }
  | { ok: false; why: string; weighed?: WeighedChoice[] };

/**
 * Whether a plan limit counts against `model`: the provider's general limits do, and a Claude
 * model's own weekly limit only for that model ("seven_day_opus", or "seven_day_overage_included",
 * which Claude Code calls the Fable limit). Usage credits ("overage") are spent only once the plan
 * is, so they don't; nor, as with the usage stop, do Codex's extra buckets ("seven_day:spark"),
 * whose ids don't name the models they cover.
 */
export function windowCountsFor(windowId: string, model: string): boolean {
  const { duration, limitId } = usageWindowParts(windowId);
  if (limitId || duration === "overage") return false;
  const family = duration === "seven_day_overage_included" ? "fable" : /^seven_day_(opus|sonnet|haiku)$/.exec(duration)?.[1];
  return !family || model.includes(family);
}

const WEEK = 7 * 24 * 3_600_000;

/**
 * Where `choice` stands under the rules: blocked when its provider is unavailable or a limit for its
 * model is used up; over when a limit for it is at the cap, or a weekly one is more than PACE_SLACK
 * ahead of the share of the week gone; else room. Usage that isn't reported counts as room, and a
 * stale report only counts against a provider, since usage only grows until a reset.
 */
export function weighChoice(rules: WorkerModels, choice: WorkerChoice, c: WorkerConditions): ChoiceState {
  const provider = providerOfModel(choice.model);
  const name = providerLabel(provider);
  const unavailable = c.unavailable(provider);
  if (unavailable) return { kind: "blocked", why: unavailable };
  const report = c.usage[provider];
  const windows = report ? usageAt(report, c.now).windows.filter((w) => windowCountsFor(w.id, choice.model)) : [];
  if (!report || !windows.length) return { kind: "room", why: `${name} hasn't reported plan usage, so its room is unknown` };
  const limit = (id: string) => `${name}'s ${usageWindowLabel(id).toLowerCase()} limit`;
  const used = windows.find((w) => w.utilization >= 1 - 1e-9 || w.status === "rejected");
  if (used) return { kind: "blocked", why: `${limit(used.id)} is used up` };
  const cap = rules.capPercent / 100;
  // Each limit's allowance: the cap, or for a weekly one the share of the week gone (plus the slack) if that's less.
  const measured = windows.map((w) => {
    const elapsed = windowLength(w.id) === WEEK && w.resetsAt !== null ? Math.min(1, Math.max(0, 1 - (w.resetsAt - c.now) / WEEK)) : null;
    const paced = elapsed !== null && elapsed + PACE_SLACK < cap;
    const allowance = paced ? elapsed + PACE_SLACK : cap;
    const at = `${limit(w.id)} is at ${formatPercent(w.utilization)}`;
    const why = paced ? `${at} with ${formatPercent(elapsed)} of the week gone` : `${at}${elapsed === null ? "" : ` with ${formatPercent(elapsed)} of the week gone`}, ${w.utilization >= cap - 1e-9 ? "at or past" : "under"} the ${rules.capPercent}% cap`;
    return { headroom: allowance - w.utilization, capped: !paced, why };
  });
  const tightest = measured.reduce((a, b) => (b.headroom < a.headroom ? b : a));
  if (tightest.headroom <= 1e-9) return { kind: "over", why: `${tightest.why}${tightest.capped ? "" : ", over pace"}`, headroom: tightest.headroom, capped: tightest.capped };
  const age = c.now - report.at;
  if (age > WORKER_USAGE_STALE_MS) return { kind: "room", why: `${name} last reported usage ${Math.round(age / 3_600_000)} hours ago, so its room is unknown` };
  return { kind: "room", why: tightest.why };
}

const describe = (model: string, effort: EffortLevel) => `${modelLabel(model)} at ${effortLabel(effort).toLowerCase()} effort`;

const ordinal = (n: number) => ["first", "second", "third", "fourth"][n - 1] ?? `${n}th`;

/**
 * The model and effort a worker runs with under `rules`, or why none can start. Explicit overrides
 * outside the rules are refused rather than changed, so the starter knows. Otherwise the worker gets
 * the first of its task's choices with room (see weighChoice); when every one that can run is over
 * pace or the cap, the one with the most headroom. An override (a model, or a provider whose choices
 * go first) runs over pace as asked, but gives way to the task's choices once it's past the cap or
 * can't run, as nothing gets around the cap. A complex task never gets a simple choice, and nothing
 * starts when no choice can run. Never changes anything else about the worker, such as its permissions.
 */
export function chooseWorkerModel(rules: WorkerModels, request: WorkerRequest, c: WorkerConditions): WorkerDecision {
  const { complexity } = request;
  // An empty override is none; one with spaces around it is the model it names.
  const model = request.model?.trim() || undefined;
  if (model !== undefined && !modelAllowed(rules, model)) {
    return { ok: false, why: `${modelLabel(model)} isn't one of the models workers may use (${rules.allowedModels.map((m) => modelLabel(m)).join(", ")}).` };
  }
  if (request.effort !== undefined && !effortAllowed(rules, request.effort)) {
    return {
      ok: false,
      why: `Workers may run from ${effortLabel(rules.minEffort).toLowerCase()} to ${effortLabel(rules.maxEffort).toLowerCase()} effort, not ${effortLabel(request.effort).toLowerCase()}.`,
    };
  }
  if (model !== undefined && request.provider !== undefined && providerOfModel(model) !== request.provider) {
    return { ok: false, why: `${modelLabel(model)} is a ${providerLabel(providerOfModel(model))} model, not one of ${providerLabel(request.provider)}'s.` };
  }
  const listed = rules[complexity];
  const choices = dedupe(listed.map((ch) => (request.effort ? { ...ch, effort: request.effort } : ch)));
  const preferred: WorkerChoice[] = model
    ? [{ model, effort: request.effort ?? listed.find((ch) => ch.model === model)?.effort ?? listed[0].effort }]
    : request.provider
      ? choices.filter((ch) => providerOfModel(ch.model) === request.provider)
      : [];
  if (request.provider && !preferred.length) {
    return { ok: false, why: `The ${complexity}-task choices have no ${providerLabel(request.provider)} model; to run on ${providerLabel(request.provider)}, pass one of its models.` };
  }
  const weighed: (WeighedChoice & { preferred: boolean })[] = [
    ...preferred.map((ch) => ({ ...ch, preferred: true })),
    ...choices.filter((ch) => !preferred.some((p) => sameChoice(p, ch))).map((ch) => ({ ...ch, preferred: false })),
  ].map((ch) => ({ ...ch, provider: providerOfModel(ch.model), state: weighChoice(rules, ch, c) }));

  const fits = (w: (typeof weighed)[number]) => w.state.kind === "room" || (w.preferred && w.state.kind === "over" && !w.state.capped);
  const runnable = weighed.filter((w) => w.state.kind !== "blocked");
  const headroom = (w: WeighedChoice) => (w.state.kind === "over" ? w.state.headroom : Infinity);
  const chosen = weighed.find(fits) ?? runnable.reduce<(typeof weighed)[number] | undefined>((best, w) => (!best || headroom(w) > headroom(best) ? w : best), undefined);
  const report = weighed.map(({ preferred: _, ...w }) => w);
  if (!chosen) {
    const all = weighed.map((w) => `${describe(w.model, w.effort)}: ${w.state.why}`).join("; ");
    return { ok: false, why: `No worker can start: ${all}. Try again once usage resets or the rules change.`, weighed: report };
  }
  const index = listed.findIndex((ch) => ch.model === chosen.model && (request.effort !== undefined || ch.effort === chosen.effort));
  const rank = index < 0 ? null : index + 1;
  const asked = request.from ?? "as asked";
  // Preferred choices exist only for an override; an effort alone changes the choices' efforts.
  const how = chosen.preferred ? asked : `as the ${ordinal(rank ?? 1)} ${complexity}-task choice${request.effort !== undefined ? `, ${asked}` : ""}`;
  const allOver = !fits(chosen);
  const passed = weighed.slice(0, weighed.indexOf(chosen)).concat(allOver ? weighed.slice(weighed.indexOf(chosen) + 1) : []);
  const instead = passed.length ? `; ${allOver ? "every choice is over, and this has the most headroom" : "passed over"}: ${passed.map((w) => `${describe(w.model, w.effort)} (${w.state.why})`).join(", ")}` : "";
  return {
    ok: true,
    model: chosen.model,
    effort: chosen.effort,
    provider: chosen.provider,
    rank,
    why: `${describe(chosen.model, chosen.effort)} ${how} (${chosen.state.why})${instead}.`,
    weighed: report,
  };
}
