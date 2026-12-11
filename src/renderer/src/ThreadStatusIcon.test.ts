import { describe, expect, it } from "vitest";
import { indicatorLabel, threadIndicator } from "./ThreadStatusIcon";

describe("threadIndicator", () => {
  it("shows a thread mid-turn or being set up as working", () => {
    for (const status of ["creating", "setting-up", "running"] as const) expect(threadIndicator(status, true, 2)).toBe("working");
  });

  it("shows an idle thread with sub-agents still running as pending, seen or not", () => {
    expect(threadIndicator("idle", true, 1)).toBe("pending");
    expect(threadIndicator("idle", false, 3)).toBe("pending");
  });

  it("tells a finished turn the user hasn't seen from one they have", () => {
    expect(threadIndicator("idle", true, 0)).toBe("ready");
    expect(threadIndicator("idle", false, 0)).toBe("seen");
  });

  it("keeps approvals and errors visible whatever else is going on", () => {
    expect(threadIndicator("awaiting-approval", false, 2)).toBe("approval");
    expect(threadIndicator("error", false, 2)).toBe("error");
  });
});

describe("indicatorLabel", () => {
  it("names setup steps and counts sub-agents", () => {
    expect(indicatorLabel("setting-up", "working", 0)).toBe("Running setup");
    expect(indicatorLabel("running", "working", 0)).toBe("Working");
    expect(indicatorLabel("idle", "pending", 1)).toBe("Waiting on 1 sub-agent");
    expect(indicatorLabel("idle", "pending", 2)).toBe("Waiting on 2 sub-agents");
  });
});
