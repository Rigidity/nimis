import { z } from "zod";
import { PERMISSION_VALUES, PROVIDER_PERMISSION_HELP, type Schedule } from "@shared/types";
import type { def as define } from "./mcp";

const once = z.strictObject({ kind: z.literal("once"), at: z.number().int().positive().max(8640000000000000).describe("Unix milliseconds.") });
const cron = z.strictObject({ kind: z.literal("cron"), cron: z.string().trim().min(1).max(256).describe("Five fields or macro in the computer's local timezone.") });
const idle = z.strictObject({ kind: z.literal("idle") });
const when = z.discriminatedUnion("kind", [once, cron, idle.describe("Idle follow-up to threadId without an assistant. Requires userRequested.")]);
const regular = z.strictObject({
  projectId: z.string().min(1).describe("Repository id or @no-project for general tasks"),
  name: z.string().max(200),
  prompt: z.string().trim().min(1).max(32000),
  when,
  threadId: z.string().min(1).nullable().describe("An active thread in the destination project, including your own thread ID to continue here. Use null for a new thread each run."),
  workspace: z.enum(["worktree", "local"]),
  model: z.string().trim().min(1).max(200),
  permissionMode: z.enum(PERMISSION_VALUES).describe("Capped by the creator’s mode. Also caps the target’s mode. " + PROVIDER_PERMISSION_HELP),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
});
// Drafts and direct requests share fields. Only the backend builds a trusted route.
export const followUpEdit = z.strictObject({
  name: regular.shape.name.regex(/^[^\r\n]*$/),
  prompt: regular.shape.prompt,
  when: z.discriminatedUnion("kind", [
    once,
    cron.extend({ cron: cron.shape.cron.regex(/^[^\r\n]+$/) }),
    z.strictObject({ kind: z.literal("idle") }),
  ]),
});
export const followUp = followUpEdit.extend({
  action: z.literal("followUp"),
  projectId: regular.shape.projectId,
  threadId: z.string().min(1).nullable().describe("Active ordinary thread to watch, or null. Required for idle, attention and thread delivery."),
  condition: z.enum(["ready", "attention"]),
  delivery: z.enum(["assistant", "thread", "worker"]),
  roleId: z.string().min(1).optional().describe("Shared role ID for worker delivery only."),
  workspace: regular.shape.workspace,
  briefing: z.boolean().optional().describe("Include project changes. Requires a repository and no watched thread."),
});
export type FollowUp = z.infer<typeof followUp>;

const requested = followUp.omit({ action: true }).extend({
  primaryId: z.string().min(1).describe("Exact assistant thread ID from list_threads. Uses its model, effort and permissions within the creator’s ceiling."),
});
export type RequestedFollowUp = z.infer<typeof requested>;
const input = z.union([regular, requested]);

// Cached sessions may still send the retired confirm flag. The request itself is the decision.
const device = z.string().trim().min(1).max(256).optional().describe("Paired desktop name or ID from list_threads. Use the same device for preview, listing and changes. Creation follows the target thread automatically.");
const revision = {
  device,
  id: z.string().min(1),
  expectedUpdatedAt: z.number().int().describe("Exact updatedAt from list_schedules. Refresh and reassess on conflict."),
};
const userRequested = z.boolean().optional().describe("When the user asked for this. Also reaches the user's and other agents' schedules in any project, assistant follow-ups included.");
const creation = { device, input, requestId: z.string().trim().min(1).max(160).describe("Unique per creation. Reuse on retry, even after deletion."),
  userRequested: z.boolean().optional().describe("When the user asked for an idle follow-up without an assistant. It becomes the user's schedule.") };
const replacement = { ...revision, input, userRequested: z.boolean().optional().describe(
  "When the user asked for this. Also reaches the user's and other agents' schedules in any project, and rebinds an assistant follow-up to its assistant's and watched thread's current provider and permission modes, within the permission caps.") };

// Both provider adapters can strip unexpected fields before invoking the tool.
// Validate the original envelope so a misplaced destination cannot be lost.
const legacy = { confirm: z.unknown().optional() };
export const createRequest = z.strictObject({ ...creation, ...legacy });
export const updateRequest = z.strictObject({ ...replacement, ...legacy });
export function scheduleRequestSchema(name: string) {
  if (name === "create_schedule") return createRequest;
  if (name === "update_schedule") return updateRequest;
}

const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const result = (s: Schedule) => ({ id: s.id, updatedAt: s.updatedAt, paused: s.paused, ...(s.skippedAt ? { skippedAt: s.skippedAt } : {}), nextRunAt: s.nextRunAt, timeZone: timeZone() });

/** An explicit stop ends the caller's authority to change schedules until its next turn.
 * Settled and missing callers get the scheduler's own explanation. */
export function live(backend: { activeCaller(id: string, write?: boolean): unknown; getThread(id: string): { settledAt: number | null } | undefined }, self: string, userRequested?: boolean) {
  // Reaching the user's schedules is a write that plan mode doesn't allow.
  if (backend.getThread(self)?.settledAt === null || userRequested) backend.activeCaller(self, !!userRequested);
}

// A paired owner lookup may yield after the tool entry check. Paired editors are rechecked
// on their own Mac by withOwner. Check local editors here at the point of mutation.
function recheckEditor(backend: Parameters<typeof live>[0], self: string, requested?: boolean) {
  if (requested && !self.startsWith("paired:")) backend.activeCaller(self, true);
}

export function scheduleTools(def: typeof define) {
  return {
    list_schedules: def({
      description: "List every schedule in the project in full, including paused, completed, the user's (user: true) and assistant follow-ups (which use their assistant's model and effort). Change managed ones directly, the user's and other agents' with userRequested. Times use Unix ms and cron in the computer's local time.",
      shape: { device, projectId: z.string().min(1).describe("Repository id or @no-project for general tasks") },
      readOnly: true,
      run: ({ backend, self }, { projectId }) => ({ timeZone: timeZone(), schedules: backend.scheduleTools.listFor(self, projectId) }),
    }),
    preview_schedule: def({
      description: "Preview the computer's local time including DST. Check the user’s timezone.",
      shape: { device, when: followUpEdit.shape.when },
      readOnly: true,
      run: ({ backend }, args) => {
        const nextRunAt = backend.scheduleTools.preview(args.when);
        return { timeZone: timeZone(), nextRunAt, local: new Date(nextRunAt).toString() };
      },
    }),
    create_schedule: def({
      description: "Schedule requested work in any registered repository or @no-project. Paired runs wait for creator connectivity and catch up once. Keep assistant and watched thread on the same desktop. Preview timing with preview_schedule. For assistant follow-ups supply primaryId, delivery (assistant, thread or worker), condition and roleId for workers instead of model, effort and permissionMode. Assistant routes wait for readiness and use the latest role instructions. Runs may spend usage and require an unsettled creator.",
      shape: creation,
      run: ({ backend, self }, args) => {
        return result(backend.scheduleTools.createFor(self, args.requestId, args.input, args.userRequested));
      },
    }),
    update_schedule: def({
      description: "Replace a managed schedule, or any other with userRequested, using the full requested definition. Project, ownership type and pause state stay fixed. Repeat the exact primaryId for assistant follow-ups. When a follow-up failed because its assistant's provider or permissions, or its watched thread's mode, changed, userRequested rebinds it.",
      shape: replacement,
      destructive: true,
      run: ({ backend, self }, args) => {
        const change = () => {
          recheckEditor(backend, self, args.userRequested);
          return result(backend.scheduleTools.updateFor(self, args.id, args.expectedUpdatedAt, args.input, args.userRequested));
        };
        return args.userRequested ? backend.scheduleTools.withOwner(args.id, change) : change();
      },
    }),
    set_schedule_paused: def({
      description: "Pause or resume a managed schedule. Resume can spend usage. Only regular schedules report the first skipped recurring time. Use run_schedule_now for regular schedules only. Edit expired follow-ups.",
      shape: { ...revision, paused: z.boolean(), userRequested },
      destructive: true,
      run: ({ backend, self }, args) => {
        const change = () => {
          recheckEditor(backend, self, args.userRequested);
          return result(backend.scheduleTools.pauseFor(self, args.id, args.expectedUpdatedAt, args.paused, args.userRequested));
        };
        return args.userRequested && !args.paused ? backend.scheduleTools.withOwner(args.id, change, true) : change();
      },
    }),
    run_schedule_now: def({
      description: "Dispatch a regular schedule once even if paused. Assistant follow-ups run only after readiness checks. May spend usage. Next time stays fixed. Retry with the same revision. Success confirms dispatch only.",
      shape: revision,
      destructive: true,
      run: async ({ backend, self }, args) => {
        const thread = await backend.scheduleTools.runFor(self, args.id, args.expectedUpdatedAt);
        return { threadId: thread.id };
      },
    }),
    delete_schedule: def({
      description: "Permanently delete the requested managed schedule. Already dispatched work continues.",
      shape: { ...revision, userRequested },
      destructive: true,
      run: ({ backend, self }, args) => {
        backend.scheduleTools.deleteFor(self, args.id, args.expectedUpdatedAt, args.userRequested);
        return { deleted: args.id };
      },
    }),
  };
}
