import { z } from "zod";

const onOff = (what: string) => z.boolean().optional().describe(what);

/**
 * What change_settings can change on the user's request (see Backend.changeSettingsFor). The usage stop
 * and the relaunch policy stay the user's to change in Settings.
 */
export const settingsChangeShape = {
  attentionMode: z.enum(["normal", "focus"]).optional().describe("Attention mode: focus holds routine updates for a digest."),
  quietHours: z.strictObject({
    enabled: z.boolean().optional(),
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("HH:MM, Mac local time."),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("HH:MM, Mac local time."),
  }).optional().describe("Phone quiet hours. Omitted fields keep their values."),
  wakeAlarms: onOff("Allow wake_user alarms."),
  autoSettleMerged: onOff("The default: settle a thread once every PR it implements is merged or closed."),
  resolveConflicts: onOff("The default: resolve merge conflicts on implemented PRs automatically."),
  providers: z.strictObject({ claude: z.boolean().optional(), codex: z.boolean().optional() }).optional()
    .describe("Turn providers on or off. At least one stays on. Running threads keep their provider."),
  projectId: z.string().optional().describe("The project for beads, by id or name from list_projects."),
  beads: z.enum(["off", "read", "write"]).optional().describe("The project's Beads access for agents."),
  threadId: z.string().optional().describe("The thread for autoSettle or pr."),
  autoSettle: onOff("This thread's auto-settle, overriding the default."),
  pr: z.string().optional().describe("A PR the thread implements, as owner/repo#number, for prConflicts."),
  prConflicts: onOff("Resolve this PR's merge conflicts automatically."),
};

const settingsChange = z.object(settingsChangeShape);
export type SettingsToolChange = z.infer<typeof settingsChange>;
