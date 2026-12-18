import { expect, it } from "vitest";
import { commitPrAction } from "./CommitPr";

it("names what Commit & PR will do from what the branch needs", () => {
  const pr = { number: 1, url: "https://github.com/o/r/pull/1", title: "t" };
  expect(commitPrAction({ uncommitted: 2, pr: null })).toBe("Commit, push & open PR");
  expect(commitPrAction({ uncommitted: 0, pr: null })).toBe("Push & open PR");
  expect(commitPrAction({ uncommitted: 2, pr })).toBe("Commit & push");
  expect(commitPrAction({ uncommitted: 0, pr })).toBe("Push");
});
