import { expect, it } from "vitest";
import { drafts, scheduleDraftKey } from "./drafts";
import { newSlot } from "./Schedules";

it("opens what was typed after an older version's briefing button from New schedule, once a new one isn't begun", () => {
  expect(newSlot()).toBe("new");
  drafts.set(scheduleDraftKey("new:Evening briefing"), "typed");
  expect(newSlot()).toBe("new:Evening briefing");
  drafts.set(scheduleDraftKey("new"), "typed");
  expect(newSlot()).toBe("new");
});
