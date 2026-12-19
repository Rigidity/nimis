// How a thread that starts another (a worker, through create_thread) picks the worker's model and
// reasoning effort when the user has rules for it (Settings.workerModels): a choice for simple tasks
// and one for complex ones, the models and efforts allowed, and a budget as a share of a provider's
// plan limits past which workers get the simple choice. The backend decides by chooseWorkerModel,
// and Settings shows what it would choose now with the same function.

import { enabledModel, modelLabel, PROVIDERS, providerOfModel, type ProviderId } from "./providers";
import { EFFORT_LEVELS, effortLabel, type EffortLevel, formatPercent, providerLabel, type ProviderUsage, tightestWindow, usageAt, usageWindowLabel, usageWindowParts } from "./types";

export type TaskComplexity = "simple" | "complex";

export interface WorkerChoice {
  model: string;
  effort: EffortLevel;
}

export interface WorkerModels {
  /** Off by default: workers get what the starting thread asks for, or the user's defaults. */
  enabled: boolean;
  /** For simple tasks, and the fallback when the budget is used up or unknown. */
  simple: WorkerChoice;
  complex: WorkerChoice;
  /** The models a worker may run with, even when asked for by name; empty allows any. */
  allowedModels: string[];
  /** The efforts a worker may run at, from `minEffort` to `maxEffort`. */
  minEffort: EffortLevel;
  maxEffort: EffortLevel;
  /**
   * Once any of a provider's plan limits is at this percentage, its workers get the simple choice.
   * No worker starts on a provider whose limit is used up, or that's stopped (Settings.usageStopPercent).
   */
  budgetPercent: number;
}

export const DEFAULT_WORKER_MODELS: WorkerModels = {
  enabled: false,
  simple: { model: "claude-sonnet-5-5", effort: "medium" },
  complex: { model: PROVIDERS.claude.defaultModel, effort: "high" },
  allowedModels: [],
  minEffort: "low",
  maxEffort: "xhigh",
  budgetPercent: 70,
};

/** The budgets Settings offers. */
export const WORKER_BUDGET_PERCENTS = [50, 60, 70, 80, 90];

const effortRank = (e: EffortLevel) => EFFORT_LEVELS.findIndex((l) => l.value === e);
const isEffort = (v: unknown): v is EffortLevel => EFFORT_LEVELS.some((l) => l.value === v);

function effortAllowed(rules: Pick<WorkerModels, "minEffort" | "maxEffort">, effort: EffortLevel): boolean {
  return effortRank(effort) >= effortRank(rules.minEffort) && effortRank(effort) <= effortRank(rules.maxEffort);
}

function modelAllowed(rules: Pick<WorkerModels, "allowedModels">, model: string): boolean {
  return rules.allowedModels.length === 0 || rules.allowedModels.includes(model);
}

// Edits from Settings that keep the rules valid, so each one saves: the simple and complex choices
// always stay within the allowed models and efforts.

const byRank = (a: EffortLevel, b: EffortLevel) => effortRank(a) - effortRank(b);
const clampEffort = (e: EffortLevel, min: EffortLevel, max: EffortLevel) => (byRank(e, min) < 0 ? min : byRank(e, max) > 0 ? max : e);

/** `rules` with a task's choice changed, allowing its model and widening the efforts to include it. */
export function withChoice(rules: WorkerModels, complexity: TaskComplexity, choice: WorkerChoice): WorkerModels {
  return {
    ...rules,
    [complexity]: choice,
    allowedModels: rules.allowedModels.length && !rules.allowedModels.includes(choice.model) ? [...rules.allowedModels, choice.model] : rules.allowedModels,
    minEffort: byRank(choice.effort, rules.minEffort) < 0 ? choice.effort : rules.minEffort,
    maxEffort: byRank(choice.effort, rules.maxEffort) > 0 ? choice.effort : rules.maxEffort,
  };
}

/** `rules` with one end of the allowed efforts moved, moving the other end and the choices' efforts to fit. */
export function withEffortRange(rules: WorkerModels, end: "minEffort" | "maxEffort", effort: EffortLevel): WorkerModels {
  const minEffort = end === "minEffort" ? effort : byRank(effort, rules.minEffort) < 0 ? effort : rules.minEffort;
  const maxEffort = end === "maxEffort" ? effort : byRank(effort, rules.maxEffort) > 0 ? effort : rules.maxEffort;
  const fit = (c: WorkerChoice) => ({ ...c, effort: clampEffort(c.effort, minEffort, maxEffort) });
  return { ...rules, minEffort, maxEffort, simple: fit(rules.simple), complex: fit(rules.complex) };
}

/** `rules` turned on, with any choice whose provider is off moved to a model of one that's on. */
export function turnedOn(rules: WorkerModels, providers: readonly ProviderId[]): WorkerModels {
  let next = { ...rules, enabled: true };
  for (const [complexity, kind] of [
    ["simple", "utilityModel"],
    ["complex", "defaultModel"],
  ] as const) {
    const model = enabledModel(next[complexity].model, providers, kind);
    if (model !== next[complexity].model) next = withChoice(next, complexity, { ...next[complexity], model });
  }
  return next;
}

/** The models the choices use, which stay allowed while any are listed. */
export function choiceModels(rules: WorkerModels): string[] {
  return [...new Set([rules.simple.model, rules.complex.model])];
}

/** `rules` with `model` allowed or not. Allowing the first also allows the choices' models; an empty list allows any. */
export function withAllowedModel(rules: WorkerModels, model: string, allowed: boolean): WorkerModels {
  if (!allowed) return { ...rules, allowedModels: choiceModels(rules).includes(model) ? rules.allowedModels : rules.allowedModels.filter((m) => m !== model) };
  return { ...rules, allowedModels: [...new Set([...choiceModels(rules), ...rules.allowedModels, model])] };
}

/**
 * Checks worker model rules from Settings. `strict` throws on anything wrong (a save); otherwise a
 * stored value that no longer fits gives way to the defaults (a load), staying on if it was on, so
 * a cost limit never quietly turns itself off.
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
  const simple = choice(v.simple);
  const complex = choice(v.complex);
  if (typeof v.enabled !== "boolean") return fail("Turn the worker model rules on or off.");
  if (!simple || !complex) return fail("Choose a model and effort for simple and for complex tasks.");
  if (!Array.isArray(v.allowedModels) || !v.allowedModels.every((m) => typeof m === "string" && m.trim())) return fail("The allowed models must be a list of model ids.");
  if (!isEffort(v.minEffort) || !isEffort(v.maxEffort) || effortRank(v.minEffort) > effortRank(v.maxEffort)) return fail("The lowest allowed effort must be at most the highest.");
  const budget = v.budgetPercent;
  if (!(typeof budget === "number" && Number.isInteger(budget) && budget >= 1 && budget <= 100)) return fail("The worker budget must be a whole percentage from 1 to 100.");
  const rules: WorkerModels = {
    enabled: v.enabled,
    simple,
    complex,
    allowedModels: [...new Set((v.allowedModels as string[]).map((m) => m.trim()))],
    minEffort: v.minEffort,
    maxEffort: v.maxEffort,
    budgetPercent: budget,
  };
  for (const [name, c] of [
    ["simple", simple],
    ["complex", complex],
  ] as const) {
    if (!modelAllowed(rules, c.model)) return fail(`The ${name}-task model, ${modelLabel(c.model)}, must be one of the allowed models.`);
    if (!effortAllowed(rules, c.effort)) return fail(`The ${name}-task effort, ${effortLabel(c.effort)}, must be within the allowed efforts.`);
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

export type WorkerDecision =
  | {
      ok: true;
      model: string;
      effort: EffortLevel;
      provider: ProviderId;
      fellBack: boolean;
      why: string;
    }
  | { ok: false; why: string };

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

/**
 * Where a model stands against the budget: "unknown" with no usage reported for its provider (an
 * API key, or no turn yet); else the tightest limit that counts for it, whether that's at the
 * budget, and whether a limit of it is used up.
 */
type Budget = { kind: "unknown" } | { kind: "known"; over: boolean; exhausted: boolean; text: string };

function budgetState(rules: WorkerModels, model: string, c: WorkerConditions): Budget {
  const provider = providerOfModel(model);
  const reported = c.usage[provider] && usageAt(c.usage[provider], c.now);
  const windows = reported ? reported.windows.filter((w) => windowCountsFor(w.id, model)) : [];
  const tight = reported ? tightestWindow({ ...reported, windows }) : null;
  if (!tight) return { kind: "unknown" };
  return {
    kind: "known",
    over: tight.utilization * 100 >= rules.budgetPercent - 1e-9,
    exhausted: windows.some((w) => w.utilization >= 1 - 1e-9 || w.status === "rejected"),
    text: `${providerLabel(provider)}'s ${usageWindowLabel(tight.id).toLowerCase()} limit is at ${formatPercent(tight.utilization)}`,
  };
}

/** Why a provider can't take a worker at all: unavailable, or a limit used up. */
function cantRun(provider: ProviderId, budget: Budget, c: WorkerConditions): string | null {
  return c.unavailable(provider) ?? (budget.kind === "known" && budget.exhausted ? `${budget.text}, used up` : null);
}

const describe = (model: string, effort: EffortLevel) => `${modelLabel(model)} at ${effortLabel(effort).toLowerCase()} effort`;

/**
 * The model and effort a worker runs with under `rules`, or why none can start. Explicit overrides
 * outside the rules are refused rather than changed, so the starter knows. When the chosen model's
 * provider is unavailable, a limit of it is used up, or its usage is unknown or at the budget, the
 * worker falls back to the simple choice. That runs past the budget and with unknown usage, as the
 * cheapest choice there is, but not on a provider that's unavailable or used up: then nothing starts.
 * Never changes anything else about the worker, such as its permissions.
 */
export function chooseWorkerModel(rules: WorkerModels, request: WorkerRequest, c: WorkerConditions): WorkerDecision {
  const base = rules[request.complexity];
  // An empty override is none; one with spaces around it is the model it names.
  request = { ...request, model: request.model?.trim() || undefined };
  if (request.model !== undefined && !modelAllowed(rules, request.model)) {
    return {
      ok: false,
      why: `${modelLabel(request.model)} isn't one of the models workers may use (${rules.allowedModels.map((m) => modelLabel(m)).join(", ")}).`,
    };
  }
  if (request.effort !== undefined && !effortAllowed(rules, request.effort)) {
    return {
      ok: false,
      why: `Workers may run from ${effortLabel(rules.minEffort).toLowerCase()} to ${effortLabel(rules.maxEffort).toLowerCase()} effort, not ${effortLabel(request.effort).toLowerCase()}.`,
    };
  }
  const model = request.model || base.model;
  const effort = request.effort ?? base.effort;
  const provider = providerOfModel(model);
  const picked = request.model || request.effort ? (request.from ?? "as asked") : `for a ${request.complexity} task`;
  const budget = budgetState(rules, model, c);
  const status = budget.kind === "known" ? ` (${budget.text}, ${budget.over ? "at or past" : "under"} the ${rules.budgetPercent}% worker budget)` : "";
  const isSimple = model === rules.simple.model && effort === rules.simple.effort;

  let reason = cantRun(provider, budget, c);
  if (!reason && !isSimple && budget.kind === "unknown") reason = `${providerLabel(provider)} hasn't reported plan usage, so the budget is unknown`;
  if (!reason && !isSimple && budget.kind === "known" && budget.over) reason = `${budget.text}, at or past the ${rules.budgetPercent}% worker budget`;
  if (!reason)
    return {
      ok: true,
      model,
      effort,
      provider,
      fellBack: false,
      why: `${describe(model, effort)} ${picked}${status}.`,
    };
  if (isSimple)
    return {
      ok: false,
      why: `No worker can start: ${reason}. Try again once usage resets or the rules change.`,
    };

  const fallback = rules.simple;
  const fallbackProvider = providerOfModel(fallback.model);
  const fallbackStop = cantRun(fallbackProvider, budgetState(rules, fallback.model, c), c);
  if (fallbackStop)
    return {
      ok: false,
      why: `No worker can start: ${reason}, and the fallback, ${describe(fallback.model, fallback.effort)}, can't run either: ${fallbackStop}.`,
    };
  return {
    ok: true,
    model: fallback.model,
    effort: fallback.effort,
    provider: fallbackProvider,
    fellBack: true,
    why: `${describe(fallback.model, fallback.effort)}, the fallback, in place of ${describe(model, effort)}: ${reason}.`,
  };
}
