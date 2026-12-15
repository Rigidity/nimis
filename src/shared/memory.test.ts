import { expect, it } from "vitest";
import { commitmentStale, type Note } from "./memory";

const base: Note = { category: "Commitments", text: "Fix it", projectId: "p", threadId: "t", when: "", why: "", state: "running" };
const thread = (status: "idle" | "running" | "awaiting-approval" | "error", settledAt: number | null = null) => ({ status, settledAt });

it("flags only open commitments that disagree with their thread", () => {
  expect(commitmentStale(base, thread("running"))).toBeNull();
  expect(commitmentStale(base, thread("awaiting-approval"))).toBeNull();
  expect(commitmentStale(base, thread("idle"))).toMatch(/idle, not running/);
  expect(commitmentStale(base, thread("error"))).toMatch(/in error, not running/);
  expect(commitmentStale(base, thread("running", 1))).toMatch(/settled/);
  expect(commitmentStale(base, undefined)).toMatch(/no longer exists/);
  for (const state of ["blocked", "waiting"] as const) {
    expect(commitmentStale({ ...base, state }, thread("idle"))).toBeNull();
    expect(commitmentStale({ ...base, state }, undefined)).toMatch(/no longer exists/);
  }
  expect(commitmentStale({ ...base, state: "done" }, undefined)).toBeNull();
  expect(commitmentStale({ ...base, state: undefined }, undefined)).toBeNull();
  expect(commitmentStale({ ...base, threadId: null }, undefined)).toBeNull();
  expect(commitmentStale({ ...base, category: "Holds" }, undefined)).toBeNull();
});
