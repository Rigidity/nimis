import { describe, expect, it } from "vitest";
import { MAX_SNOOZE_OPTIONS } from "@shared/types";
import { addSnoozeLength } from "./snoozeLengths";

describe("addSnoozeLength", () => {
  it("adds a typed length in order", () => {
    expect(addSnoozeLength([60, 1440], "3h")).toEqual({ lengths: [60, 180, 1440] });
    expect(addSnoozeLength([60], " 15m ")).toEqual({ lengths: [15, 60] });
  });

  it("says why it can't add one", () => {
    expect(addSnoozeLength([60], "soon")).toEqual({ problem: expect.stringMatching(/"soon" isn't a length/) });
    expect(addSnoozeLength([60], "1h")).toEqual({ problem: "1 hour is already there." });
    const full = Array.from({ length: MAX_SNOOZE_OPTIONS }, (_, i) => i + 1);
    expect(addSnoozeLength(full, "2d")).toEqual({ problem: `Keep at most ${MAX_SNOOZE_OPTIONS} lengths.` });
  });
});
