// How a thread that starts another (a worker, through create_thread) picks the worker's model and
// reasoning effort when the user has rules for it (Settings.workerModels): ranked choices for simple
// tasks and for complex ones, which may mix providers, and the models and efforts allowed. A worker
// gets the first choice for its task whose provider has room: on pace for the week, and under the
// usage stop (Settings.usageStopPercent), the one cap there is. The backend decides by
// chooseWorkerModel, and Settings shows what it would choose now with the same function.

import { enabledModel, modelLabel, modelOptions, PROVIDERS, providerOfModel, type ProviderId } from "./providers";
import { EFFORT_LEVELS, effortLabel, type EffortLevel, formatPercent, providerLabel, type ProviderUsage, usageAt, usageWindowLabel, usageWindowParts, windowHasReset, windowLength, windowStart } from "./types";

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
}

export const DEFAULT_WORKER_MODELS: WorkerModels = {
  enabled: false,
  simple: [{ model: "claude-sonnet-5-6", effort: "medium" }],
  complex: [{ model: PROVIDERS.claude.defaultModel, effort: "high" }],
  allowedModels: [],
  minEffort: "low",
  maxEffort: "xhigh",
};

/** Each task's usual model, of a provider's (ProviderInfo). */
const USUAL_MODEL = { simple: "utilityModel", complex: "defaultModel" } as const;

/** The most choices a task may have. */
export const MAX_WORKER_CHOICES = 4;

/**
 * How far weekly use may run ahead of the share of its period gone before a provider is over pace, so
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

/** Why workers may not run with this model or effort under `rules`, or null if they may. */
export function outsideWorkerRules(rules: WorkerModels, { model, effort }: { model?: string; effort?: EffortLevel }): string | null {
  if (model !== undefined && !modelAllowed(rules, model)) return `${modelLabel(model)} isn't one of the models workers may use (${rules.allowedModels.map((m) => modelLabel(m)).join(", ")}).`;
  if (effort !== undefined && !effortAllowed(rules, effort)) {
    return `Workers may run from ${effortLabel(rules.minEffort).toLowerCase()} to ${effortLabel(rules.maxEffort).toLowerCase()} effort, not ${effortLabel(effort).toLowerCase()}.`;
  }
  return null;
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
  const efforts = choices.map((c) => c.effort);
  return {
    ...rules,
    [complexity]: choices,
    allowedModels: rules.allowedModels.length ? [...new Set([...rules.allowedModels, ...choices.map((c) => c.model)])] : rules.allowedModels,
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
 * A choice to add to a task's, at its last choice's effort, or null when there's no model left to
 * add: the usual model of an enabled provider the task doesn't use yet, so a second choice moves work
 * to another plan, then the enabled providers' usual and other models, cheapest first for simple
 * tasks. Only allowed models while the allowed models are restricted, so adding never widens them.
 */
export function nextChoice(rules: WorkerModels, complexity: TaskComplexity, providers: readonly ProviderId[]): WorkerChoice | null {
  const choices = rules[complexity];
  const usual = (p: ProviderId) => PROVIDERS[p][USUAL_MODEL[complexity]];
  const fresh = providers.filter((p) => !choices.some((c) => providerOfModel(c.model) === p)).map(usual);
  // Provider lists go strongest first.
  const others = modelOptions(null, providers).map((o) => o.value);
  const model = [...fresh, ...providers.map(usual), ...(complexity === "simple" ? others.reverse() : others)].find((m) => !choices.some((c) => c.model === m) && modelAllowed(rules, m));
  return model ? { model, effort: choices[choices.length - 1].effort } : null;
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
    next = withChoices(next, complexity, next[complexity].map((c) => ({ ...c, model: enabledModel(c.model, providers, USUAL_MODEL[complexity]) })));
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
 * and a `budgetPercent`) carry over as one-choice lists, without the budget: the usage stop is the
 * one cap.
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
  const rules: WorkerModels = {
    enabled: v.enabled,
    simple,
    complex,
    allowedModels: [...new Set((v.allowedModels as string[]).map((m) => m.trim()))],
    minEffort: v.minEffort,
    maxEffort: v.maxEffort,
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
 * where that's known, by the backend), or no account of it can take the work (`halted`, see automaticBlocked).
 */
export function providerUnavailable(
  provider: ProviderId,
  s: { providers: readonly ProviderId[]; halted: { why: string; stopped: boolean; name?: string } | null; installed?: (provider: ProviderId) => boolean },
): string | null {
  if (!s.providers.includes(provider)) return `${providerLabel(provider)} is turned off`;
  if (s.installed && !s.installed(provider)) return `${providerLabel(provider)} isn't installed`;
  if (!s.halted) return null;
  return s.halted.stopped ? `${s.halted.name ?? providerLabel(provider)}'s work is stopped at its usage limit` : s.halted.why.replace(/\.$/, "");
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
  /**
   * The usage stop (Settings.usageStopPercent), or null when it's off. A choice with any limit for
   * its model at it is over, the 5-hour one too, which the stop itself doesn't watch, and a weekly
   * one when the user starts work despite the stop.
   */
  stopPercent: number | null;
}

/**
 * Where a choice stands: "room" when its provider has room; "unknown" when its usage isn't reported
 * or is stale, where the order decides as for room; "over" when a weekly limit for its model is over
 * pace, or any limit for it is at the usage stop (`atStop`), with how far (`headroom`, negative); "blocked" when it can't run at all, as when its provider
 * is stopped at the usage stop or a limit for its model is used up.
 */
export type ChoiceState = { kind: "room" | "unknown"; why: string } | { kind: "over"; why: string; headroom: number; atStop: boolean } | { kind: "blocked"; why: string };

/** A choice's state in a few words, for Settings and get_usage. */
export function choiceStateLabel(state: ChoiceState): string {
  if (state.kind === "over") return state.atStop ? "At usage stop" : "Over pace";
  return { room: "Has room", unknown: "Usage unknown", blocked: "Can't run" }[state.kind];
}

/** A choice the decision weighed, and where it stood. */
export interface WeighedChoice extends WorkerChoice {
  state: ChoiceState;
}

export type WorkerDecision =
  | {
      ok: true;
      model: string;
      effort: EffortLevel;
      provider: ProviderId;
      /** Its place in the task's choices, from 1; null when it ran as an override asked. */
      rank: number | null;
      why: string;
      /** Every choice weighed, in the order they were: the task's choices, unless an override came first. */
      weighed: WeighedChoice[];
    }
  | {
      ok: false;
      why: string;
      weighed: WeighedChoice[];
      /** The request's own arguments don't fit together or with the choices, so the starter can fix them and try again. */
      fixable?: boolean;
    };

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
 * Where `choice` stands: blocked when its provider is unavailable (stopped at the usage stop among
 * them) or a limit for its model is used up; over when any limit for it is at the usage stop, or a
 * weekly one is more than PACE_SLACK ahead of the share of its period gone; else room. Usage that isn't reported is unknown,
 * and so is a stale report that shows room, but a stale one still counts against a provider, since
 * usage only grows until a reset.
 */
export function weighChoice(choice: WorkerChoice, c: WorkerConditions): ChoiceState {
  const provider = providerOfModel(choice.model);
  const name = providerLabel(provider);
  const unavailable = c.unavailable(provider);
  if (unavailable) return { kind: "blocked", why: unavailable };
  const report = c.usage[provider];
  if (!report) return { kind: "unknown", why: `${name} hasn't reported plan usage` };
  const windows = usageAt(report, c.now).windows.filter((w) => windowCountsFor(w.id, choice.model));
  if (!windows.length) return { kind: "unknown", why: `${name} hasn't reported a limit that counts for ${modelLabel(choice.model)}` };
  const limit = (id: string) => `${name}'s ${usageWindowLabel(id).toLowerCase()} limit`;
  const used = windows.find((w) => w.utilization >= 1 - 1e-9 || w.status === "rejected");
  if (used) return { kind: "blocked", why: `${limit(used.id)} is used up` };
  const measured = windows.map((w) => {
    // The share of the week gone, for a weekly limit that says when it resets and hasn't since the report.
    // One the provider reset early has only the time since then to spread its use over.
    const start = windowLength(w.id) === WEEK && !windowHasReset(w, c.now) ? windowStart(w) : null;
    const elapsed = start === null || w.resetsAt === null ? null : Math.max(0, (c.now - start) / (w.resetsAt - start));
    const span = start === null || w.resetsAt! - start >= WEEK ? "the week" : "the time from its early reset to the next";
    return {
      at: `${limit(w.id)} is at ${formatPercent(w.utilization)}${elapsed === null ? "" : ` with ${formatPercent(elapsed)} of ${span} gone`}`,
      // Without pace (a 5-hour limit, or a weekly one that doesn't say when it resets), only the usage stop.
      paceRoom: elapsed === null ? Infinity : elapsed + PACE_SLACK - w.utilization,
      stopRoom: c.stopPercent === null ? Infinity : c.stopPercent / 100 - w.utilization,
      used: w.utilization,
    };
  });
  const least = (room: (m: (typeof measured)[number]) => number) => measured.reduce((a, b) => (room(b) < room(a) ? b : a));
  const worst = least((m) => Math.min(m.paceRoom, m.stopRoom));
  const headroom = Math.min(worst.paceRoom, worst.stopRoom);
  const stopped = least((m) => m.stopRoom);
  if (stopped.stopRoom <= 1e-9) return { kind: "over", why: `${stopped.at}, at or past the ${c.stopPercent}% usage stop`, headroom, atStop: true };
  const paced = least((m) => m.paceRoom);
  if (paced.paceRoom <= 1e-9) return { kind: "over", why: `${paced.at}, over pace`, headroom, atStop: false };
  const age = c.now - report.at;
  if (age > WORKER_USAGE_STALE_MS) return { kind: "unknown", why: `${name} last reported usage ${Math.round(age / 3_600_000)} hours ago` };
  // The limit nearest pace or the stop, or else the fullest.
  return { kind: "room", why: least((m) => Math.min(m.paceRoom, m.stopRoom, 1 - m.used)).at };
}

const describe = (model: string, effort: EffortLevel) => `${modelLabel(model)} at ${effortLabel(effort).toLowerCase()} effort`;

/**
 * The model and effort a worker runs with under `rules`, or why none can start. Explicit overrides
 * outside the rules are refused rather than changed, so the starter knows. Otherwise the worker gets
 * the first of its task's choices with room or unknown usage (see weighChoice); when every one that
 * can run is over, one under the usage stop before one at it, then the most headroom. An override (a
 * model, or a provider whose choices go first) runs over pace as asked, but gives way to the task's
 * choices at the usage stop or when it can't run. An effort alone applies to
 * whichever choice runs. A complex task never gets a simple choice, and nothing starts when no choice
 * can run. Never changes anything else about the worker, such as its permissions.
 */
export function chooseWorkerModel(rules: WorkerModels, request: WorkerRequest, c: WorkerConditions): WorkerDecision {
  const { complexity, effort } = request;
  // An empty override is none; one with spaces around it is the model it names.
  const model = request.model?.trim() || undefined;
  const refuse = (why: string, fixable?: true): WorkerDecision => ({ ok: false, why, weighed: [], ...(fixable && { fixable }) });
  const outside = outsideWorkerRules(rules, { model, effort });
  if (outside) return refuse(outside);
  if (model !== undefined && request.provider !== undefined && providerOfModel(model) !== request.provider) {
    return refuse(`${modelLabel(model)} is a ${providerLabel(providerOfModel(model))} model, not one of ${providerLabel(request.provider)}'s.`, true);
  }
  const listed = rules[complexity];
  const preferred: WorkerChoice[] = model
    ? [{ model, effort: listed.find((ch) => ch.model === model)?.effort ?? listed[0].effort }]
    : request.provider
      ? listed.filter((ch) => providerOfModel(ch.model) === request.provider)
      : [];
  if (request.provider && !preferred.length) {
    return refuse(`The ${complexity}-task choices have no ${providerLabel(request.provider)} model; to run on ${providerLabel(request.provider)}, pass one of its models.`, true);
  }
  // Weighing reads only the model, so an effort override is applied to whichever choice runs.
  const entries = [...preferred.map((ch) => ({ ch, preferred: true })), ...listed.filter((ch) => !preferred.some((p) => p.model === ch.model)).map((ch) => ({ ch, preferred: false }))].map((e) => ({
    ...e,
    model: e.ch.model,
    effort: effort ?? e.ch.effort,
    state: weighChoice(e.ch, c),
  }));
  type Entry = (typeof entries)[number];
  const weighed = entries.map(({ model, effort, state }) => ({ model, effort, state }));
  const roomy = (e: Entry) => e.state.kind === "room" || e.state.kind === "unknown";
  const fits = (e: Entry) => roomy(e) || (e.preferred && e.state.kind === "over" && !e.state.atStop);
  // When none fits: under the usage stop before at it, then the most headroom; ties go to the earlier.
  const better = (a: Entry, b: Entry) => a.state.kind === "over" && b.state.kind === "over" && (a.state.atStop !== b.state.atStop ? b.state.atStop : a.state.headroom > b.state.headroom);
  const runnable = entries.filter((e) => e.state.kind !== "blocked");
  // A preferred choice with room before one over pace, which runs as asked before the others.
  const chosen = entries.find((e) => e.preferred && roomy(e)) ?? entries.find(fits) ?? runnable.reduce<Entry | undefined>((best, e) => (!best || better(e, best) ? e : best), undefined);
  if (!chosen) {
    const all = entries.map((e) => `${describe(e.model, e.effort)}: ${e.state.why}`).join("; ");
    return { ok: false, why: `No worker can start: ${all}. Try again once usage resets or the rules change.`, weighed };
  }
  const rank = chosen.preferred ? null : listed.indexOf(chosen.ch) + 1;
  const asked = request.from ?? "as asked";
  const how = rank === null ? asked : `as ${complexity}-task choice ${rank}${effort !== undefined ? `, ${asked}` : ""}`;
  const allOver = !fits(chosen);
  const at = entries.indexOf(chosen);
  const others = (list: Entry[]) => list.map((e) => `${describe(e.model, e.effort)} (${e.state.why})`).join(", ");
  const passed = entries.filter((e, i) => i < at);
  const rest = entries.filter((e) => e !== chosen);
  const instead = allOver
    ? `; no choice has room, so the closest runs (under the usage stop first, then the most headroom)${rest.length ? `; the others: ${others(rest)}` : ""}`
    : passed.length
      ? `; passed over: ${others(passed)}`
      : "";
  return {
    ok: true,
    model: chosen.model,
    effort: chosen.effort,
    provider: providerOfModel(chosen.model),
    rank,
    why: `${describe(chosen.model, chosen.effort)} ${how} (${chosen.state.why})${instead}.`,
    weighed,
  };
}
