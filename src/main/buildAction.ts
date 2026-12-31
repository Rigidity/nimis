import { z } from "zod";
import { MAX_BUILD_SLOTS } from "@shared/types";
import type { BuildAction } from "@shared/buildQueue";

const slotId = z.string().min(1).max(100);
export const buildAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("capacity"), limit: z.int().min(1).max(MAX_BUILD_SLOTS) }),
  z.strictObject({ action: z.literal("drain"), enabled: z.boolean() }),
  z.strictObject({ action: z.enum(["next", "withdraw", "release"]), slotId }),
  z.strictObject({ action: z.enum(["pause", "boost"]), slotId, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("move"), slotId, target: slotId }),
  z.strictObject({ action: z.literal("stop"), slotId, taskId: z.string().min(1), toolId: z.string().min(1) }),
]) satisfies z.ZodType<BuildAction>;
