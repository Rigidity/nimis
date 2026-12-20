import { z } from "zod";
import { MAX_SNOOZE_MINUTES } from "@shared/types";

/** snooze_thread's timing, which a paired desktop checks the same way (see pairedAgents.ts). */
export const snoozeTiming = {
  minutes: z.number().int().positive().max(MAX_SNOOZE_MINUTES).optional().describe("Whole minutes from when the snooze is applied."),
  until: z.number().int().positive().optional().describe("Exact future Unix milliseconds within 365 days. Use for calendar times in the user's timezone."),
};
