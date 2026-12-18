import { z } from "zod";
import { PROVIDER_PERMISSION_HELP, type Schedule } from "@shared/types";
import type { def as define } from "./mcp";

const once = z.strictObject({ kind: z.literal("once"), at: z.number().int().positive().max(8640000000000000).describe("Unix milliseconds.") });
const cron = z.strictObject({ kind: z.literal("cron"), cron: z.string().trim().min(1).max(256).describe("Five fields or macro in the Mac's local timezone.") });
const when = z.discriminatedUnion("kind", [once, cron]);
const input = z.strictObject({
  projectId: z.string().min(1).describe("Repository id or @no-project for general tasks"),
  name: z.string().max(200),
  prompt: z.string().trim().min(1).max(32000),
  when,
  threadId: z.string().min(1).nullable().describe("Another active thread in this project, or null for a new thread."),
  workspace: z.enum(["worktree", "local"]),
  model: z.string().trim().min(1).max(200),
  permissionMode: z.enum(["plan", "default", "acceptEdits", "auto", "bypassPermissions"]).describe("Capped by the creator’s mode. Also caps the target’s mode. " + PROVIDER_PERMISSION_HELP),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
});
// Only the local review can turn this draft into an assistant-owned schedule.
// Keep the regular schedule commands and their delegation checks separate.
export const followUpEdit = z.strictObject({
  name: input.shape.name.regex(/^[^\r\n]*$/),
  prompt: input.shape.prompt,
  when: z.discriminatedUnion("kind", [
    once,
    cron.extend({ cron: cron.shape.cron.regex(/^[^\r\n]+$/) }),
    z.strictObject({ kind: z.literal("idle") }),
  ]),
});
export const followUp = followUpEdit.extend({
  action: z.literal("followUp"),
  projectId: input.shape.projectId,
  threadId: z.string().min(1).nullable().describe("Active ordinary thread to watch, or null. Required for idle, attention and thread delivery."),
  condition: z.enum(["ready", "attention"]),
  delivery: z.enum(["assistant", "thread", "worker"]),
  roleId: z.string().min(1).optional().describe("Shared role ID for worker delivery only."),
  workspace: input.shape.workspace,
  briefing: z.boolean().optional().describe("Include project changes. Requires a repository and no watched thread."),
});
export type FollowUp = z.infer<typeof followUp>;

// Sessions with cached definitions may still send the retired confirm flag. The
// non-strict parse drops it, and the request itself is the decision.
const revision = {
  id: z.string().min(1),
  expectedUpdatedAt: z.number().int().describe("Exact updatedAt from list_schedules. Refresh and reassess on conflict."),
};
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const result = (s: Schedule) => ({ id: s.id, updatedAt: s.updatedAt, paused: s.paused, ...(s.skippedAt ? { skippedAt: s.skippedAt } : {}), nextRunAt: s.nextRunAt, timeZone: timeZone() });

/** An explicit stop ends the caller's authority to change schedules until its next turn.
 * Settled and missing callers get the scheduler's own explanation. */
function live(backend: { activeCaller(id: string): unknown; getThread(id: string): { settledAt: number | null } | undefined }, self: string) {
  if (backend.getThread(self)?.settledAt === null) backend.activeCaller(self);
}

export function scheduleTools(def: typeof define) {
  return {
    list_schedules: def({
      description: "List project schedules including paused and completed. Elsewhere only yours are visible. Only managed schedules are editable. Times use Unix ms and local Mac cron.",
      shape: { projectId: z.string().min(1).describe("Repository id or @no-project for general tasks") },
      readOnly: true,
      run: ({ backend, self }, { projectId }) => ({ timeZone: timeZone(), schedules: backend.scheduleTools.listFor(self, projectId) }),
    }),
    preview_schedule: def({
      description: "Preview Mac local time including DST. Check the user’s timezone.",
      shape: { when },
      readOnly: true,
      run: ({ backend }, args) => {
        const nextRunAt = backend.scheduleTools.preview(args.when);
        return { timeZone: timeZone(), nextRunAt, local: new Date(nextRunAt).toString() };
      },
    }),
    create_schedule: def({
      description: "Schedule requested work in any registered repository or @no-project (local). Preview timing with preview_schedule. Runs may spend usage unattended, require an unsettled creator and report skipped runs for busy targets.",
      shape: { input, requestId: z.string().trim().min(1).max(160).describe("Unique per creation. Reuse on retry, even after deletion.") },
      run: ({ backend, self }, args) => {
        live(backend, self);
        return result(backend.scheduleTools.createFor(self, args.requestId, args.input));
      },
    }),
    update_schedule: def({
      description: "Replace a managed schedule using the full requested definition. Project and pause state stay fixed.",
      shape: { ...revision, input },
      destructive: true,
      run: ({ backend, self }, args) => {
        live(backend, self);
        return result(backend.scheduleTools.updateFor(self, args.id, args.expectedUpdatedAt, args.input));
      },
    }),
    set_schedule_paused: def({
      description: "Pause or resume a managed schedule. Resume can spend usage and reports the first skipped recurring time. Use run_schedule_now to catch up or run an expired one-off.",
      shape: { ...revision, paused: z.boolean() },
      destructive: true,
      run: ({ backend, self }, args) => {
        live(backend, self);
        return result(backend.scheduleTools.pauseFor(self, args.id, args.expectedUpdatedAt, args.paused));
      },
    }),
    run_schedule_now: def({
      description: "Dispatch once even if paused. May spend usage. Next time stays fixed. Retry with the same revision. Success confirms dispatch only.",
      shape: revision,
      destructive: true,
      run: async ({ backend, self }, args) => {
        live(backend, self);
        const thread = await backend.scheduleTools.runFor(self, args.id, args.expectedUpdatedAt);
        return { threadId: thread.id };
      },
    }),
    delete_schedule: def({
      description: "Permanently delete the requested managed schedule. Already dispatched work continues.",
      shape: revision,
      destructive: true,
      run: ({ backend, self }, args) => {
        live(backend, self);
        backend.scheduleTools.deleteFor(self, args.id, args.expectedUpdatedAt);
        return { deleted: args.id };
      },
    }),
  };
}
