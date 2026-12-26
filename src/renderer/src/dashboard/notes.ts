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
