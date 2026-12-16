import { z } from "zod";
import type { Schedule } from "@shared/types";
import type { def as define } from "./mcp";

const when = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("once"), at: z.number().int().positive().max(8640000000000000).describe("Unix milliseconds.") }),
  z.strictObject({ kind: z.literal("cron"), cron: z.string().trim().min(1).max(256).describe("Five fields or macro in the Mac's local timezone.") }),
]);
const input = z.strictObject({
  projectId: z.string().min(1).describe("Repository id or @no-project for general tasks"),
  name: z.string().max(200),
  prompt: z.string().trim().min(1).max(32000),
  when,
  threadId: z.string().min(1).nullable().describe("Another active thread in this project, or null for a new thread."),
  workspace: z.enum(["worktree", "local"]),
  model: z.string().trim().min(1).max(200),
  permissionMode: z.enum(["plan", "default", "acceptEdits", "auto", "bypassPermissions"]).describe("Also caps an existing target's own mode. Never exceed the creator's permissions."),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
});
const confirm = z.literal(true).describe("Only after the user explicitly requested this change, including any recurrence and usage.");
const revision = {
  id: z.string().min(1),
  expectedUpdatedAt: z.number().int().describe("Exact updatedAt from list_schedules. Refresh and reassess on conflict."),
  confirm,
};
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const result = (s: Schedule) => ({ id: s.id, updatedAt: s.updatedAt, paused: s.paused, nextRunAt: s.nextRunAt, timeZone: timeZone() });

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
      description: "Schedule explicitly requested work. Preview timing first. Cross-project creation and replacement and @no-project (local) require direct approval. Runs may spend usage, require an unsettled creator and dispatch only to idle existing targets.",
      shape: { input, confirm, requestId: z.string().trim().min(1).max(160).describe("Unique per creation. Reuse on retry, even after deletion.") },
      run: async ({ backend, self, call }, args) => result(await backend.scheduleTools.createFor(self, args.requestId, args.input, call.signal)),
    }),
    update_schedule: def({
      description: "Replace a managed schedule in place only on explicit instructions for the full definition. Project and pause state stay fixed.",
      shape: { ...revision, input },
      destructive: true,
      run: async ({ backend, self, call }, args) => result(await backend.scheduleTools.updateFor(self, args.id, args.expectedUpdatedAt, args.input, call.signal)),
    }),
    set_schedule_paused: def({
      description: "Pause or resume a managed schedule. Resume skips missed times and can spend usage again.",
      shape: { ...revision, paused: z.boolean() },
      destructive: true,
      run: ({ backend, self }, args) => result(backend.scheduleTools.pauseFor(self, args.id, args.expectedUpdatedAt, args.paused)),
    }),
    run_schedule_now: def({
      description: "Dispatch once even if paused. May spend usage. Next time stays fixed. Retry with the same revision. Success confirms dispatch only.",
      shape: revision,
      destructive: true,
      run: async ({ backend, self }, args) => {
        const thread = await backend.scheduleTools.runFor(self, args.id, args.expectedUpdatedAt);
        return { threadId: thread.id };
      },
    }),
    delete_schedule: def({
      description: "Permanently remove a managed schedule after explicit user confirmation. Already dispatched work continues.",
      shape: revision,
      destructive: true,
      run: ({ backend, self }, args) => {
        backend.scheduleTools.deleteFor(self, args.id, args.expectedUpdatedAt);
        return { deleted: args.id };
      },
    }),
  };
}
