import { resumeWaitText } from "./status";
import { describe, expect, it } from "vitest";
import { tasksText } from "./activity";
import { indicatorLabel, threadIndicator } from "./ThreadStatusIcon";

const agents = (n: number) => ({ subagents: n, otherTasks: 0 });
const commands = (n: number) => ({ subagents: 0, otherTasks: n });

describe("threadIndicator", () => {
  it("shows a thread mid-turn or being set up as working", () => {
    for (const status of ["creating", "setting-up", "running"] as const) expect(threadIndicator(status, true, agents(2))).toBe("working");
  });

  it("shows an idle thread with sub-agents or background commands still running as pending, seen or not", () => {
    expect(threadIndicator("idle", true, agents(1))).toBe("pending");
    expect(threadIndicator("idle", false, agents(3))).toBe("pending");
    expect(threadIndicator("idle", true, commands(1))).toBe("pending");
    expect(threadIndicator("idle", false, commands(1))).toBe("pending");
  });

  it("tells a finished turn the user hasn't seen from one they have", () => {
    expect(threadIndicator("idle", true, undefined)).toBe("ready");
    expect(threadIndicator("idle", false, { subagents: 0, otherTasks: 0 })).toBe("seen");
  });

  it("keeps approvals and errors visible whatever else is going on", () => {
    expect(threadIndicator("awaiting-approval", false, agents(2))).toBe("approval");
    expect(threadIndicator("error", false, commands(2))).toBe("error");
  });
});

describe("indicatorLabel", () => {
  it("names setup steps and counts what the thread is waiting on", () => {
    expect(indicatorLabel({ status: "setting-up" }, "working", undefined)).toBe("Running setup");
    expect(indicatorLabel({ status: "running" }, "working", undefined)).toBe("Working");
    expect(indicatorLabel({ status: "idle" }, "pending", agents(1))).toBe("Waiting on 1 sub-agent");
    expect(indicatorLabel({ status: "idle" }, "pending", agents(2))).toBe("Waiting on 2 sub-agents");
    expect(indicatorLabel({ status: "idle" }, "pending", commands(1))).toBe("Waiting on 1 background task");
    expect(indicatorLabel({ status: "idle" }, "pending", { subagents: 1, otherTasks: 2 })).toBe("Waiting on 1 sub-agent and 2 background tasks");
  });
});

describe("a thread waiting to be resumed", () => {
  it("says why instead of what it was doing", () => {
    expect(indicatorLabel({ status: "running", resumeWait: "busy" }, "working")).toBe("Waiting to resume: this computer is low on memory");
    expect(indicatorLabel({ status: "idle", resumeWait: "turn" }, "seen")).toBe("Waiting to resume: threads go one at a time");
    expect(indicatorLabel({ status: "setting-up", resumeWait: "crash" }, "working")).toBe("Waiting to resume: Nimis stopped unexpectedly");
    expect(resumeWaitText("busy", "Studio Mac")).toBe("Waiting to resume: Studio Mac is low on memory");
  });
});

describe("tasksText", () => {
  it("is empty when nothing runs", () => {
    expect(tasksText(undefined)).toBe("");
    expect(tasksText({ subagents: 0, otherTasks: 0 })).toBe("");
  });
});
