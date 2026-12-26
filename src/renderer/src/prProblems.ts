// The one menu for what Nimis does about problems on PRs that threads are implementing. It's still two
// settings: change_settings and a PR's own pause are about conflicts alone.
import type { Settings } from "@shared/types";

type PrProblemSettings = Pick<Settings, "resolveConflicts" | "notifyPrActivity">;

export const PR_PROBLEMS = [
  { value: "both", label: "Fix conflicts and tell threads", resolveConflicts: true, notifyPrActivity: true },
  { value: "conflicts", label: "Fix conflicts only", resolveConflicts: true, notifyPrActivity: false },
  { value: "tell", label: "Tell threads only", resolveConflicts: false, notifyPrActivity: true },
  { value: "off", label: "Do nothing", resolveConflicts: false, notifyPrActivity: false },
] as const;

export type PrProblemsChoice = (typeof PR_PROBLEMS)[number]["value"];

export const prProblemsChoice = (s: PrProblemSettings): PrProblemsChoice =>
  PR_PROBLEMS.find((o) => o.resolveConflicts === s.resolveConflicts && o.notifyPrActivity === s.notifyPrActivity)!.value;

export function prProblemsPatch(choice: PrProblemsChoice): PrProblemSettings {
  const { resolveConflicts, notifyPrActivity } = PR_PROBLEMS.find((o) => o.value === choice)!;
  return { resolveConflicts, notifyPrActivity };
}
