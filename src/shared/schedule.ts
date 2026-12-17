import type { Schedule, ScheduleInput } from "./types";

// Scheduled threads: when a schedule runs, as a time or a cron expression, and the presets the UI offers.

export function sameScheduleTask(current: Schedule, input: ScheduleInput): boolean {
  return current.threadId === input.threadId && current.projectId === input.projectId &&
    current.prompt === input.prompt.trim() && current.briefing === !!input.briefing &&
    current.route?.primaryId === input.route?.primaryId && current.route?.assistantId === input.route?.assistantId &&
    (current.route?.delivery !== "worker" || current.workspace === input.workspace) &&
    current.route?.roleId === input.route?.roleId && current.route?.condition === input.route?.condition && current.route?.delivery === input.route?.delivery;
}

/** Keep a pending check on rename, but never carry it over to a different task. */
export function pendingScheduleCheck(current: Schedule, input: ScheduleInput): number | null {
  if (!current.route || current.paused || !sameScheduleTask(current, input)) return null;
  if (current.when.kind === "idle" && input.when.kind === "idle") return current.nextRunAt;
  if (current.when.kind === "once" && input.when.kind === "once" && current.when.at === input.when.at) return current.nextRunAt;
  return current.when.kind === "cron" && input.when.kind === "cron" &&
    presetCron(cronPreset(current.when.cron)) === presetCron(cronPreset(input.when.cron)) ? current.nextRunAt : null;
}

/** When a schedule runs: once at a moment, or whenever a cron expression (in local time) matches. */
export type ScheduleWhen = { kind: "idle" } | { kind: "once"; at: number } | { kind: "cron"; cron: string };

/** A parsed five-field cron expression: the values each field allows. */
interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** The day-of-month and day-of-week fields start with "*": with neither, cron matches a day if either field does. */
  anyDay: boolean;
  anyWeekday: boolean;
}

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

const NAMES: Record<number, string[]> = {
  3: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
  4: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
};

function fieldValue(text: string, field: number): number {
  const names = NAMES[field];
  const named = names?.indexOf(text.toLowerCase()) ?? -1;
  if (named >= 0) return field === 3 ? named + 1 : named;
  if (!/^\d+$/.test(text)) throw new Error(`"${text}" isn't a ${FIELDS[field].name}.`);
  return Number(text);
}

function parseField(text: string, field: number): Set<number> {
  const { name, min, max } = FIELDS[field];
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^([^/]+)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error(`"${part}" isn't a ${name}.`);
    const [, range, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw new Error(`"${part}" has a step of 0.`);
    let from: number;
    let to: number;
    if (range === "*") [from, to] = [min, max];
    else {
      const [a, b] = range.split("-");
      from = fieldValue(a, field);
      // "5/15" means from 5 to the end, every 15.
      to = b !== undefined ? fieldValue(b, field) : stepText !== undefined ? max : from;
    }
    if (from < min || to > max || from > to) throw new Error(`"${part}" is outside the ${name}s (${min}–${max}).`);
    for (let v = from; v <= to; v += step) values.add(field === 4 && v === 7 ? 0 : v);
  }
  return values;
}

/** Shorthands cron accepts in place of the five fields. */
const MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

/** Reads a cron expression: five fields (minute, hour, day of month, month, day of week) or a macro like "@daily". Throws saying what's wrong. */
function parseCron(expr: string): CronSpec {
  const text = MACROS[expr.trim().toLowerCase()] ?? expr.trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new Error("A cron expression has five fields: minute, hour, day of month, month and day of week.");
  const [minutes, hours, days, months, weekdays] = parts.map((p, i) => parseField(p, i));
  // As in Vixie cron, a day field starting with "*" (like "*/2") doesn't count as restricted for the OR rule.
  return { minutes, hours, days, months, weekdays, anyDay: parts[2].startsWith("*"), anyWeekday: parts[4].startsWith("*") };
}

/** How far ahead nextCronRun looks: far enough for "29 Feb", which can be eight years away. */
const SEARCH_DAYS = 366 * 9;

function dayMatches(spec: CronSpec, d: Date): boolean {
  if (!spec.months.has(d.getMonth() + 1)) return false;
  const day = spec.days.has(d.getDate());
  const weekday = spec.weekdays.has(d.getDay());
  // Cron's rule: with both day fields restricted, either one matching is enough; otherwise both must.
  return spec.anyDay || spec.anyWeekday ? day && weekday : day || weekday;
}

/**
 * The first moment after `after` (a whole minute, in local time) that the cron expression matches,
 * or null if it matches none in the next several years. Throws if the expression doesn't parse.
 */
export function nextCronRun(expr: string, after: number): number | null {
  const spec = parseCron(expr);
  // The next whole minute, in absolute time: local-time setters would read a time in the hour that
  // repeats when clocks go back as its first occurrence, an hour earlier, and give a time already past.
  const start = new Date(Math.floor(after / 60_000) * 60_000 + 60_000);
  const hours = [...spec.hours].sort((a, b) => a - b);
  const minutes = [...spec.minutes].sort((a, b) => a - b);
  for (let i = 0; i < SEARCH_DAYS; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (!dayMatches(spec, day)) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
        // A time a clock change skipped lands an hour off; it still counts once, at the moment it maps to.
        // One in the hour that repeats reads as its first occurrence, which may be past: it's skipped.
        if (at >= start.getTime()) return at;
      }
    }
  }
  return null;
}

/** When a schedule runs next after `after`: its time if that's still to come, or the cron's next match. */
export function nextRun(when: ScheduleWhen, after: number): number | null {
  if (when.kind === "idle") return after + 60_000;
  if (when.kind === "once") return when.at > after ? when.at : null;
  return nextCronRun(when.cron, after);
}

/**
 * When a schedule runs next after `after`, or why it won't: a one-off whose time has passed, or a
 * cron expression that doesn't parse or never matches. The backend and the editor both say it this way.
 */
export function nextRunOrError(when: ScheduleWhen, after: number): { at: number } | { error: string } {
  let at: number | null;
  try {
    at = nextRun(when, after);
  } catch (err) {
    return { error: `That cron expression won't do: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (at === null) return { error: when.kind === "once" ? "That time has passed. Pick one still to come." : "That cron expression never matches a real date." };
  return { at };
}

/** The simple repeats the UI offers; anything else is edited as a cron expression. */
export type RepeatPreset =
  | { kind: "hourly"; minute: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekdays"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  | { kind: "custom"; cron: string };

export function presetCron(preset: RepeatPreset): string {
  switch (preset.kind) {
    case "hourly":
      return `${preset.minute} * * * *`;
    case "daily":
      return `${preset.minute} ${preset.hour} * * *`;
    case "weekdays":
      return `${preset.minute} ${preset.hour} * * 1-5`;
    case "weekly":
      return `${preset.minute} ${preset.hour} * * ${preset.weekday}`;
    case "custom":
      return preset.cron.trim();
  }
}

/** The preset a cron expression is, or "custom". */
export function cronPreset(cron: string): RepeatPreset {
  const fields = cron.trim().split(/\s+/);
  const num = (s: string | undefined, max: number) => (s !== undefined && /^\d+$/.test(s) && Number(s) <= max ? Number(s) : null);
  if (fields.length === 5) {
    const [m, h, dom, mon, dow] = fields;
    const minute = num(m, 59);
    const hour = num(h, 23);
    if (minute !== null && dom === "*" && mon === "*") {
      if (h === "*" && dow === "*") return { kind: "hourly", minute };
      if (hour !== null && dow === "*") return { kind: "daily", hour, minute };
      if (hour !== null && dow === "1-5") return { kind: "weekdays", hour, minute };
      const weekday = num(dow, 7);
      if (hour !== null && weekday !== null) return { kind: "weekly", weekday: weekday % 7, hour, minute };
    }
  }
  return { kind: "custom", cron: cron.trim() };
}

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function timeOfDay(hour: number, minute: number): string {
  return new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** A schedule's repeat in words: "Every day at 9:00 AM", "Weekdays at 9:00 AM", "Cron 0 9 1 * *". */
export function describeCron(cron: string): string {
  const p = cronPreset(cron);
  switch (p.kind) {
    case "hourly":
      return p.minute === 0 ? "Every hour" : `Every hour at :${String(p.minute).padStart(2, "0")}`;
    case "daily":
      return `Every day at ${timeOfDay(p.hour, p.minute)}`;
    case "weekdays":
      return `Weekdays at ${timeOfDay(p.hour, p.minute)}`;
    case "weekly":
      return `${WEEKDAYS[p.weekday]}s at ${timeOfDay(p.hour, p.minute)}`;
    case "custom":
      return `Cron ${p.cron}`;
  }
}
