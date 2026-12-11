import { describe, expect, it } from "vitest";
import type { PrStatus } from "@shared/types";
import { NIMIS_NOTE, prActivity, prActivityMessage } from "./prActivity";

const status = (over: Partial<PrStatus> = {}): PrStatus => ({ head: "a", checks: "pending", failed: [], running: 0, review: "review-required", unresolved: 0, ...over });
const check = (name: string, summary: string | null = null, url: string | null = null) => ({ name, summary, url });

describe("prActivity", () => {
  it("says nothing about the first status seen, or one that's gone", () => {
    expect(prActivity(null, status({ checks: "failing", failed: [check("test")], unresolved: 4, review: "changes-requested" }))).toBeNull();
    expect(prActivity(status(), null)).toBeNull();
  });

  it("reports checks that newly failed on the same commit, and every failure on a new one", () => {
    const before = status({ checks: "failing", failed: [check("lint")] });
    expect(prActivity(before, before)).toBeNull();
    expect(prActivity(before, status({ checks: "failing", failed: [check("lint"), check("test")] }))?.failed).toEqual([check("test")]);
    expect(prActivity(before, status({ head: "b", checks: "failing", failed: [check("lint")] }))?.failed).toEqual([check("lint")]);
    // Not while other checks still run: then all together, once they've finished.
    const running = status({ checks: "failing", failed: [check("lint")], running: 2 });
    expect(prActivity(status({ running: 3 }), running)).toBeNull();
    expect(prActivity(running, status({ checks: "failing", failed: [check("lint"), check("test")] }))?.failed).toEqual([check("lint"), check("test")]);
    // A re-run on the same commit that fails again is news once it finishes.
    expect(prActivity(status({ checks: "pending", failed: [], running: 1 }), before)?.failed).toEqual([check("lint")]);
    expect(prActivity(before, status({ head: "b", checks: "passing" }))).toBeNull();
  });

  it("reports more unresolved review threads, and a request for changes when it's new", () => {
    expect(prActivity(status({ unresolved: 1 }), status({ unresolved: 3 }))).toEqual({ failed: [], newThreads: 2, changesRequested: false });
    expect(prActivity(status({ unresolved: 3 }), status({ unresolved: 1 }))).toBeNull();
    expect(prActivity(status(), status({ review: "changes-requested" }))).toEqual({ failed: [], newThreads: 0, changesRequested: true });
    expect(prActivity(status({ review: "changes-requested" }), status({ review: "changes-requested" }))).toBeNull();
    expect(prActivity(status(), status({ review: "approved" }))).toBeNull();
  });
});

describe("prActivityMessage", () => {
  it("names the failed checks with what they said, and how to read their logs", () => {
    const text = prActivityMessage("acme/app", 12, { failed: [check("test", "2 tests failed", "https://ci/1"), check("lint")], newThreads: 0, changesRequested: false });
    expect(text.startsWith(`${NIMIS_NOTE} Checks failed on PR acme/app#12:\n- \`test\`: 2 tests failed (https://ci/1)\n- \`lint\`\n`)).toBe(true);
    expect(text).toContain("gh pr checks 12 -R acme/app");
    expect(text).not.toContain("review");
  });

  it("describes review activity, and both together", () => {
    expect(prActivityMessage("acme/app", 12, { failed: [], newThreads: 1, changesRequested: false })).toContain("New review comments on PR acme/app#12: 1 new unresolved review thread.");
    const both = prActivityMessage("acme/app", 12, { failed: [check("test")], newThreads: 2, changesRequested: true });
    expect(both).toContain("Checks failed on PR acme/app#12");
    expect(both).toContain("a reviewer requested changes; 2 new unresolved review threads.");
  });
});
