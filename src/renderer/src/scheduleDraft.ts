import { NO_PROJECT, permissionWithin, type Thread } from "@shared/types";
// The schedule editor's form, and turning it into a schedule and back. Kept free of React so it's testable.

import { cronPreset, nextRunOrError, pendingScheduleCheck, presetCron, type RepeatPreset, type ScheduleWhen } from "@shared/schedule";
import type { EffortLevel, PermissionMode, Project, Schedule, ScheduleInput, ScheduleRoute, Settings, Workspace } from "@shared/types";
import { newThreadDefaults } from "@shared/projectDefaults";

export type Repeat = "idle" | "once" | RepeatPreset["kind"];

export const REPEATS: { value: Repeat; label: string }[] = [
  { value: "once", label: "Once" },
  { value: "idle", label: "Once when idle" },
  { value: "hourly", label: "Every hour" },
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Every week" },
  { value: "custom", label: "Custom (cron)" },
];

/** Where the prompt goes: "new" for a new thread each time, or a thread's id. */
export const NEW_THREAD = "new";

export interface ScheduleDraft {
  route?: ScheduleRoute;
  name: string;
  projectId: string;
  prompt: string;
  target: string;
  workspace: Workspace;
  model: string;
  permissionMode: PermissionMode;
  effort: EffortLevel;
  repeat: Repeat;
  /** For "once": a datetime-local value, "2026-12-11T09:00". */
  onceAt: string;
  /** For daily, weekdays and weekly: a time input's value, "09:00". */
  time: string;
  /** For hourly: the minute past the hour. */
  minute: number;
  /** For weekly: 0 for Sunday to 6 for Saturday. */
  weekday: number;
  /** For custom. */
  cron: string;
  /** A briefing: a new thread each time, told what changed since the last one, its reply sent to the phone. */
  briefing: boolean;
}

export function draftRouteError(
  draft: ScheduleDraft,
  current: Schedule | undefined,
  owner: Pick<Thread, "id" | "provider" | "permissionMode"> | undefined,
  target: Pick<Thread, "id" | "permissionMode"> | undefined,
): string | null {
  const { route } = draft;
  if (!route) return null;
  if (!owner) return current?.creatorId ? "Restore the original assistant or create a new schedule." : "Choose an available assistant.";
  const saved = current?.route;
  if (route.provider !== owner.provider || (saved && saved.assistantId === route.assistantId &&
      (saved.primaryId !== owner.id || saved.provider !== owner.provider || current.permissionMode !== owner.permissionMode))) {
    return "The assistant or its access changed. Restore the original settings or create a new schedule.";
  }
  if (draft.briefing) return null;
  if (!target) return draft.target === NEW_THREAD ? null : "Choose an active thread.";
  if (saved && current.threadId === target.id && saved.targetMode !== target.permissionMode) {
    return "Thread permissions changed. Restore the original mode or create a new schedule.";
  }
  return permissionWithin(target.permissionMode, owner.permissionMode) ? null : "The thread exceeds the assistant’s permission limit.";
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A moment as a datetime-local input's value, in local time. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A datetime-local input's value as a moment, or null if it's empty or not one. */
export function fromLocalInput(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  return new Date(y, mo - 1, d, h, mi).getTime();
}

function parseTime(time: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  return m ? { hour: Math.min(23, Number(m[1])), minute: Math.min(59, Number(m[2])) } : { hour: 9, minute: 0 };
}

type ThreadChoices = Pick<ScheduleDraft, "workspace" | "model" | "permissionMode" | "effort">;

/** A new thread's settings in `project`: its own defaults where set, else Settings › New threads. */
function threadDefaults(settings: Settings, project: Pick<Project, "defaults"> | undefined): ThreadChoices {
  const d = newThreadDefaults(settings, project);
  return { workspace: d.workspace, model: d.defaultModel, permissionMode: d.defaultPermissionMode, effort: d.defaultEffort };
}

/**
 * A new schedule moved to another project. Choices still at the old project's defaults take the new
 * one's; ones the user changed stay.
 */
export function moveDraft(d: ScheduleDraft, settings: Settings, from: Pick<Project, "defaults"> | undefined, to: Pick<Project, "defaults"> | undefined): ThreadChoices {
  const before = threadDefaults(settings, from);
  const after = threadDefaults(settings, to);
  const keep = <K extends keyof ThreadChoices>(key: K) => (d[key] === before[key] ? after[key] : d[key]);
  return { workspace: keep("workspace"), model: keep("model"), permissionMode: keep("permissionMode"), effort: keep("effort") };
}

/** A new schedule's form: weekdays at 9 AM, a new thread with the project's defaults (see newThreadDefaults). */
export function newDraft(projectId: string, settings: Settings, now = Date.now(), project?: Pick<Project, "defaults">): ScheduleDraft {
  // A one-off defaults to the next whole hour.
  const nextHour = new Date(now);
  nextHour.setHours(nextHour.getHours() + 1, 0, 0, 0);
  return {
    name: "",
    projectId,
    prompt: "",
    target: NEW_THREAD,
    ...threadDefaults(settings, project),
    repeat: "weekdays",
    onceAt: toLocalInput(nextHour.getTime()),
    time: "09:00",
    minute: 0,
    weekday: 1,
    cron: "0 9 * * 1-5",
    briefing: false,
  };
}

export const BRIEFINGS = [
  {
    name: "Morning briefing",
    time: "09:00",
    prompt: "Short morning briefing. Lead with blockers and decisions, then PRs, CI and releases. Include source URLs and flag stale or unavailable information. Report here only, without taking action.",
  },
  {
    name: "Evening briefing",
    time: "18:00",
    prompt: "Short evening briefing. Lead with outcomes and decisions, then progress, PRs, CI, releases and blockers. Include source URLs and flag stale or unavailable information. Report here only, without taking action.",
  },
];

export function briefingDraft(projectId: string, settings: Settings, briefing: (typeof BRIEFINGS)[number], project?: Pick<Project, "defaults">): ScheduleDraft {
  // A briefing only reports, so it runs in the project's folder rather than a worktree of its own each time.
  const draft = { ...newDraft(projectId, settings, Date.now(), project), ...briefing, workspace: "local" as const, briefing: true };
  const when = draftWhen(draft);
  if (when?.kind === "cron") draft.cron = when.cron;
  return draft;
}

/** The form for editing a schedule. */
export function draftFrom(s: Schedule, now = Date.now()): ScheduleDraft {
  const base = {
    ...(s.route && { route: { roleId: s.route.roleId, assistantId: s.route.assistantId, primaryId: s.route.primaryId, provider: s.route.provider, targetMode: s.route.targetMode, delivery: s.route.delivery, condition: s.route.condition } }),
    name: s.name,
    projectId: s.projectId,
    prompt: s.prompt,
    target: s.threadId ?? NEW_THREAD,
    // A general task never chose a repository workspace. Only draftInput forces local.
    workspace: s.projectId === NO_PROJECT ? "worktree" as const : s.workspace,
    model: s.model,
    permissionMode: s.permissionMode,
    effort: s.effort,
    briefing: s.briefing,
    onceAt: toLocalInput(s.when.kind === "once" ? s.when.at : now + 3_600_000),
    time: "09:00",
    minute: 0,
    weekday: 1,
    cron: s.when.kind === "cron" ? s.when.cron : "0 9 * * 1-5",
  };
  if (s.when.kind === "idle") return { ...base, repeat: "idle" };
  if (s.when.kind === "once") return { ...base, repeat: "once" };
  const p = cronPreset(s.when.cron);
  const time = "hour" in p ? `${pad(p.hour)}:${pad(p.minute)}` : base.time;
  return {
    ...base,
    repeat: p.kind,
    time,
    minute: p.kind === "hourly" ? p.minute : base.minute,
    weekday: p.kind === "weekly" ? p.weekday : base.weekday,
  };
}

/** When the form says to run, or null while it doesn't say (an empty date). */
export function draftWhen(d: ScheduleDraft): ScheduleWhen | null {
  if (d.repeat === "idle") return { kind: "idle" };
  if (d.repeat === "once") {
    const at = fromLocalInput(d.onceAt);
    return at === null ? null : { kind: "once", at };
  }
  const { hour, minute } = parseTime(d.time);
  const preset: RepeatPreset =
    d.repeat === "hourly"
      ? { kind: "hourly", minute: Math.max(0, Math.min(59, Math.round(d.minute) || 0)) }
      : d.repeat === "daily"
        ? { kind: "daily", hour, minute }
        : d.repeat === "weekdays"
          ? { kind: "weekdays", hour, minute }
          : d.repeat === "weekly"
            ? { kind: "weekly", weekday: d.weekday, hour, minute }
            : { kind: "custom", cron: d.cron };
  return { kind: "cron", cron: presetCron(preset) };
}

/** When the form's schedule would next run, or why it can't: a time that's passed, or a cron expression that won't do. */
export function draftNextRun(d: ScheduleDraft, now = Date.now(), current?: Schedule): { at: number } | { error: string } {
  if (d.route && (d.target === NEW_THREAD || d.briefing) && (d.route.condition === "attention" || d.route.delivery === "thread"))
    return { error: "Choose a watched thread, or use Ready with assistant or worker delivery." };
  if (d.repeat === "idle" && (d.briefing || d.target === NEW_THREAD)) return { error: "Turn off Briefing and choose an existing thread." };
  const input = current && draftInput(d);
  const pending = current && input && pendingScheduleCheck(current, input);
  if (pending != null) return { at: pending };
  const when = draftWhen(d);
  return when ? nextRunOrError(when, now) : { error: "Pick a date and time." };
}

/** What to save, or null if the form isn't complete. */
export function draftInput(d: ScheduleDraft): ScheduleInput | null {
  const when = draftWhen(d);
  if (!when || !d.prompt.trim()) return null;
  return {
    ...(d.route && { route: d.route }),
    projectId: d.projectId,
    name: d.name,
    prompt: d.prompt,
    when,
    threadId: d.briefing || d.target === NEW_THREAD ? null : d.target,
    workspace: d.projectId === NO_PROJECT ? "local" : d.workspace,
    model: d.model,
    permissionMode: d.permissionMode,
    effort: d.effort,
    briefing: d.briefing,
  };
}
