import { describe, expect, it } from "vitest";
import { parseNotice } from "../renderer/src/parseNotice";
import { groupThreadUpdates, parseThreadNews } from "../renderer/src/parseThreadNews";
import { handoffInNote, handoffOutNote } from "./assistant";
import { prActivityMessage, reviewPushMessage } from "./prActivity";
import { watchNote } from "./watches";

const goal = (summary: string) =>
  `Assistant goal: ${summary}. Inspect get_goal for current details. Report only, no authorization to act or ship.`;

describe("Nimis notices in history", () => {
  it("previews the latest goal snapshot and keeps PR problems above routine overflow", () => {
    const text = watchNote([
      goal("active, 3 blocked"),
      ...[1, 2, 3, 4].map(id => `"Build" (t${id}) finished its turn.`),
      goal("paused, waiting for approval, 3 verified, 4 decision, 5 blocked"),
      '"Build" (t1): its PR a/b#1 at abc — CI rollup failing (1 failed).',
      '"Build" (t2): its PR a/b#2 at def — Review decision changes-requested, 2 unresolved.',
    ]);
    const { urgent, rest } = groupThreadUpdates(parseThreadNews(text)!);
    expect(urgent).toMatchObject([
      { count: 2, status: "Goal paused", title: "Waiting for approval · #5 blocked · #4 needs a decision · #3 verified" },
      { pr: "a/b#1 at abc" }, { pr: "a/b#2 at def" },
    ]);
    expect(rest.map(row => row.id)).toEqual(["t4"]);
    expect(parseThreadNews(text.replace("3 verified", "3 unknown"))).toBeNull();
  });

  it("keeps a large goal compact", () => {
    const jobs = Array.from({ length: 50 }, (_, i) => `${i + 1} review`);
    expect(parseThreadNews(watchNote([goal(["exhausted", ...jobs].join(", "))])))
      .toMatchObject([{ status: "Goal exhausted", title: "50 for review" }]);
  });

  it("recognizes generated notices and leaves lookalikes alone", () => {
    const activity = prActivityMessage("a/b", 1, {
      failed: [{ name: "test", summary: "failed", url: null }],
      newThreads: 2, changesRequested: true, conflicts: true,
    });
    expect(parseNotice(activity)?.rows).toEqual([
      "https://github.com/a/b/pull/1", "Failed checks · test",
      "a reviewer requested changes; 2 new unresolved review threads", "Merge conflict",
    ]);
    const review = reviewPushMessage(["- a/b#1: abc -> def"]);
    expect(parseNotice(review)?.rows).toEqual(["https://github.com/a/b/pull/1 · abc → def"]);
    expect(parseNotice(handoffOutNote("Codex"))?.heading).toBe("Preparing new session");
    expect(parseNotice(handoffInNote([]))?.heading).toBe("New session");
    for (const text of ["From Nimis: hello", "From Nimis: Checks failed on PR a/b#1:", "Quote " + review,
      activity + " edited", handoffOutNote(null) + " edited", review.replace("abc -> def", "new push")]) {
      expect(parseNotice(text)).toBeNull();
    }
  });
});
