import { z } from "zod";
import { QUESTION_MODES } from "@shared/dashboard";
import { PROVIDER_IDS, type ProviderId } from "@shared/providers";

const onOff = (what: string) => z.boolean().optional().describe(what);

/**
 * What change_settings can change on the user's request (see Backend.changeSettingsFor). The usage stop,
 * the worker model rules and the relaunch policy stay the user's to change in Settings.
 */
export const settingsChangeShape = {
  attentionMode: z.enum(["normal", "focus"]).optional().describe("Attention mode: focus holds routine updates that would alert, for one catch-up."),
  sleepMode: onOff("For when the user is asleep or away: until it's turned off, alerts wait, questions go to their dashboard and ordinary approvals in Auto threads are allowed. wake_user still rings. Outside bypass the user confirms turning it on."),
  sleepNotifications: onOff("Let alerts and phone messages through during sleep mode."),
  quietHours: z.strictObject({
    enabled: z.boolean().optional(),
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("HH:MM, the computer's local time."),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("HH:MM, the computer's local time."),
  }).optional().describe("Phone quiet hours. Omitted fields keep their values."),
  wakeAlarms: onOff("Allow wake_user alarms."),
  autoSettleMerged: onOff("The default: settle a thread once every PR it implements is merged or closed."),
  hideThreadsByDefault: onOff("The default: hide threads from the user's other computers (paired desktops). Their phone still sees them."),
  resolveConflicts: onOff("The default: resolve merge conflicts on implemented PRs automatically."),
  agentQuestions: z.enum(QUESTION_MODES).optional().describe("How the assistant, and threads agents or schedules start, ask the user things: ask stops the thread until the user answers, dashboard asks there and carries on, decide also makes cheap choices for now."),
  ownQuestions: z.enum(QUESTION_MODES).optional().describe("The same for threads the user starts."),
  providers: z.strictObject(Object.fromEntries(PROVIDER_IDS.map(id => [id, z.boolean().optional()])) as Record<ProviderId, z.ZodOptional<z.ZodBoolean>>).optional()
    .describe("Turn providers on or off. At least one stays on. Running threads keep their provider."),
  projectId: z.string().optional().describe("The project for beads, by id or name from list_projects."),
  beads: z.enum(["off", "read", "write"]).optional().describe("The project's Beads access for agents."),
  threadId: z.string().optional().describe("The thread for autoSettle, hideFromComputers, questions or pr."),
  autoSettle: onOff("This thread's auto-settle, overriding the default."),
  hideFromComputers: onOff("Hide this thread from the user's other computers (true) or show it there (false), overriding the default. Threads a hidden thread starts begin hidden too."),
  questions: z.enum([...QUESTION_MODES, "default"]).optional().describe("How this thread asks, overriding the setting. default follows it again."),
  pr: z.string().optional().describe("A PR the thread implements, as owner/repo#number, for prConflicts."),
  prConflicts: onOff("Pause (false) or resume (true) resolving this PR's merge conflicts; resuming also clears a block. Only applies while resolveConflicts is on."),
};

export type SettingsToolChange = z.infer<z.ZodObject<typeof settingsChangeShape>>;

/** A whole change_settings call, checked before a provider can strip keys it doesn't know, like usageStopPercent. */
export const settingsChangeRequest = z.strictObject({ ...settingsChangeShape, userRequested: z.boolean().optional() });
