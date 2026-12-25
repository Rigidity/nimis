// Picks what agents wrote for the page out of the dashboard's items: notes on PRs, results and suggestions.

import { type DashboardItem, type OutcomeBody, type ReadyBody, type SuggestionBody } from "@shared/dashboard";
import { prIdentity } from "@shared/workDecision";

export type ReadyNote = DashboardItem<ReadyBody>;
export type Outcome = DashboardItem<OutcomeBody>;
export type Suggestion = DashboardItem<SuggestionBody>;

const shown = (item: DashboardItem) => item.state === "open" && !item.held;

/** Each PR's note, by prIdentity. */
export function notesByPr(items: readonly DashboardItem[]): Map<string, ReadyNote> {
  const notes = new Map<string, ReadyNote>();
  for (const item of items) {
    const key = shown(item) && item.body.kind === "ready" && item.pr && prIdentity(item.pr);
    if (key) notes.set(key, item as ReadyNote);
  }
  return notes;
}

/** Results agents shared, the longest waiting first, as finished threads are. */
export const outcomes = (items: readonly DashboardItem[]): Outcome[] => items.filter((i): i is Outcome => shown(i) && i.body.kind === "outcome");

/** Suggested work, newest first. */
export const suggestions = (items: readonly DashboardItem[]): Suggestion[] =>
  items.filter((i): i is Suggestion => shown(i) && i.body.kind === "suggestion").sort((a, b) => b.createdAt - a.createdAt);

/** What a ready PR's row says from its note. */
export const noteLine = ({ body: { lookClosely } }: ReadyNote): string => (lookClosely ? `Look closely: ${lookClosely}` : "");
