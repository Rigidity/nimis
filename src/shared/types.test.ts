import { describe, expect, it } from "vitest";
import { usageAt } from "./types";

describe("usageAt", () => {
  it("counts a window whose reset time has passed as empty, and leaves the others", () => {
    const usage = {
      windows: [
        { id: "five_hour", utilization: 0.95, resetsAt: 1000, status: "rejected" },
        { id: "seven_day", utilization: 0.4, resetsAt: 5000, status: "allowed" },
      ],
      at: 0,
    };
    expect(usageAt(usage, 2000).windows).toEqual([
      { id: "five_hour", utilization: 0, resetsAt: 1000, status: "allowed" },
      { id: "seven_day", utilization: 0.4, resetsAt: 5000, status: "allowed" },
    ]);
  });
});
