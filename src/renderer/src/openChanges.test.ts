import { beforeEach, expect, it, vi } from "vitest";
import { openChanges, useOpenChanges } from "./openChanges";

// Runs an effect when its dependencies change, as React does within one mounted view.
let last: unknown[] | undefined;
beforeEach(() => (last = undefined));
vi.mock("react", async (importOriginal) => ({ ...await importOriginal<typeof import("react")>(), useEffect(effect: () => void, deps: unknown[]) {
  const same = last && deps.length === last.length && deps.every((dep, i) => dep === last![i]);
  last = deps;
  if (!same) effect();
} }));

it("shows a PR's changes once, when its thread's view is ready", () => {
  const other = vi.fn(), show = vi.fn();
  openChanges("a", "acme/app#1");
  useOpenChanges("b", other);
  useOpenChanges(null, show);
  expect(show).not.toHaveBeenCalled();
  useOpenChanges("a", show);
  expect(show.mock.calls).toEqual([["acme/app#1"]]);
  // Opening the thread again later doesn't show them again.
  useOpenChanges(null, show);
  useOpenChanges("a", show);
  expect(show).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
});
