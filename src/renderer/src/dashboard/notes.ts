// Picks what agents wrote for the page out of the dashboard's items: notes on PRs, results and suggestions.

import type { DashboardItem, OutcomeBody, ReadyNote, SuggestionBody } from "@shared/dashboard";

export type Outcome = DashboardItem<OutcomeBody>;
export type Suggestion = DashboardItem<SuggestionBody>;

const shown = (item: DashboardItem) => item.state === "open";

/** Results agents shared, the longest waiting first, as finished threads are. */
export const outcomes = (items: readonly DashboardItem[]): Outcome[] => items.filter((i): i is Outcome => shown(i) && i.body.kind === "outcome");

/** Suggested work, newest first. */
export const suggestions = (items: readonly DashboardItem[]): Suggestion[] =>
  items.filter((i): i is Suggestion => shown(i) && i.body.kind === "suggestion").sort((a, b) => b.createdAt - a.createdAt);

/** What agents last called the stack that the notes are about. */
export const stackTitle = (notes: readonly (Pick<ReadyNote, "body"> | undefined)[]): string | undefined =>
  notes.flatMap((n) => n?.body.stack ?? []).reduce<ReadyNote["body"]["stack"]>((a, b) => (a && a.at >= b.at ? a : b), undefined)?.title;

export function splitOutcomes(items: readonly DashboardItem[]) {
  const ready: Outcome[] = [], trying: Outcome[] = [], later: Outcome[] = [];
  for (const item of outcomes(items)) {
    const { saved, experience, movedToTry } = item.body;
    if (saved) later.push(item);
    else if (experience || movedToTry) trying.push(item);
    else ready.push(item);
  }
  return { ready, trying, later };
}

/** Keep the earliest option's position, with combined sessions first. Never join unrelated projects by name. */
export function tryGroups(items: readonly Outcome[]) {
  const groups = new Map<string, Outcome[]>();
  for (const item of items) {
    const group = item.body.experience?.group;
    // No-project and assistant threads have no public project ID. Keep their groups within the thread.
    const id = group && (item.projectId || item.threadId)
      ? JSON.stringify([item.projectId, item.projectId ? null : item.threadId, group.toLowerCase()]) : item.id;
    const options = groups.get(id) ?? [];
    options.push(item);
    groups.set(id, options);
  }
  return Array.from(groups, ([id, options]) => ({
    id, options: options.sort((a, b) => Number(!!b.body.experience?.combined) - Number(!!a.body.experience?.combined)),
  }));
}
