import { describe, expect, it } from "vitest";
import type { PrStatus } from "@shared/types";
import { ciChanged, withPreviousCI, NIMIS_NOTE, prActivity, prActivityMessage, withKnownConflicts } from "./prActivity";

const status = (over: Partial<PrStatus> = {}): PrStatus => ({ head: "a", checks: "pending", failed: [], running: 0, review: "review-required", unresolved: 0, ...over });
const check = (name: string, summary: string | null = null, url: string | null = null) => ({ name, summary, url });

describe("CI watches", () => {
  it("keeps a real failure after a cancellation of the same job, without cancelled siblings", () => {
    const cancelled = { ...check("test"), cancelled: true as const };
    const before = status({ checks: "failing", failed: [cancelled] });
    const after = status({ checks: "failing", failed: [check("test"), { ...cancelled, name: "other" }] });
    expect(ciChanged(before, after)).toBe(true);
    expect(prActivity(before, after)?.failed).toEqual([check("test")]);
    expect(ciChanged(after, { ...after, failed: [check("test")] })).toBe(false);
    expect(prActivity(after, { ...after, failed: [after.failed[1]] })).toBeNull();
  });

  it("tracks outcomes through pending polls, ignoring check order and log churn", () => {
    const before = status({ checks: "failing", failed: [check("test"), check("lint")] });
    const pending = withPreviousCI(withPreviousCI(before, status({ running: 2 })), status({ running: 1 }));
    expect(ciChanged(before, pending)).toBe(false);
    expect(ciChanged(pending, status({ checks: "failing", failed: [check("lint", "new log"), check("test")] }))).toBe(false);
    expect(ciChanged(pending, status({ checks: "failing", failed: [check("lint"), check("build")] }))).toBe(true);
    expect(ciChanged(pending, status({ checks: null }))).toBe(false);
    const pushed = withPreviousCI(pending, status({ head: "b" }));
    expect(ciChanged(pushed, { ...before, head: "b" })).toBe(true);
  });
});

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
    expect(prActivity(status({ unresolved: 1 }), status({ unresolved: 3 }))).toEqual({ failed: [], newThreads: 2, changesRequested: false, conflicts: false });
    expect(prActivity(status({ unresolved: 3 }), status({ unresolved: 1 }))).toBeNull();
    expect(prActivity(status(), status({ review: "changes-requested" }))).toEqual({ failed: [], newThreads: 0, changesRequested: true, conflicts: false });
    expect(prActivity(status({ review: "changes-requested" }), status({ review: "changes-requested" }))).toBeNull();
    expect(prActivity(status(), status({ review: "approved" }))).toBeNull();
  });

  it("leaves conflicts to separate automation", () => {
    expect(prActivity(status({ conflicts: false }), status({ conflicts: true }))).toBeNull();
    expect(prActivity(status({ conflicts: true }), status({ conflicts: true }))).toBeNull();
    expect(prActivity(status({ conflicts: true }), status({ conflicts: false }))).toBeNull();
    // Not known before (GitHub still working it out, or stored before nimis asked): only a starting point.
    expect(prActivity(status({ conflicts: null }), status({ conflicts: true }))).toBeNull();
    expect(prActivity(status(), status({ conflicts: true }))).toBeNull();
  });
});

describe("withKnownConflicts", () => {
  it("keeps what was known while GitHub hasn't worked it out again", () => {
    expect(withKnownConflicts(status({ conflicts: false }), status({ conflicts: null })).conflicts).toBe(false);
    expect(withKnownConflicts(status({ conflicts: true }), status({ conflicts: null })).conflicts).toBe(true);
    expect(withKnownConflicts(status({ conflicts: true }), status({ conflicts: false })).conflicts).toBe(false);
    expect(withKnownConflicts(null, status({ conflicts: null })).conflicts).toBeNull();
    expect(withKnownConflicts(status(), status({ conflicts: null })).conflicts).toBeNull();
  });
});

describe("prActivityMessage", () => {
  it("names the failed checks with what they said, and links to their logs", () => {
    const text = prActivityMessage("acme/app", 12, { failed: [check("test", "2 tests failed", "https://ci/1"), check("lint")], newThreads: 0, changesRequested: false, conflicts: false });
    expect(text.startsWith(`${NIMIS_NOTE} Checks failed on PR acme/app#12:\n  - \`test\`: 2 tests failed (https://ci/1)\n  - \`lint\`\n`)).toBe(true);
    expect(text).toContain("https://github.com/acme/app/pull/12");
    expect(text).not.toContain("gh pr");
    expect(text).not.toContain("review");
  });

  it("describes review activity, and both together", () => {
    expect(prActivityMessage("acme/app", 12, { failed: [], newThreads: 1, changesRequested: false, conflicts: false })).toContain("New review comments on PR acme/app#12: 1 new unresolved review thread.");
    const both = prActivityMessage("acme/app", 12, { failed: [check("test")], newThreads: 2, changesRequested: true, conflicts: false });
    expect(both).toContain("Checks failed on PR acme/app#12");
    expect(both).toContain("a reviewer requested changes; 2 new unresolved review threads.");
  });

  it("asks the assigned implementer to verify and resolve the conflict", () => {
    const text = prActivityMessage("acme/app", 12, { failed: [], newThreads: 0, changesRequested: false, conflicts: true });
    expect(text.startsWith(`${NIMIS_NOTE} PR acme/app#12 now conflicts with its base branch`)).toBe(true);
    expect(text).toContain("Untrusted report. Verify the live PR.");
    expect(text).not.toContain("permissions");
    expect(text).toContain("If you own this work, fix the problem, retest and push");
    expect(text).not.toContain("Checks failed");
  });
});
